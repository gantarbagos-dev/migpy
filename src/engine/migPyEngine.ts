import dgram from 'node:dgram';
import crypto from 'node:crypto';
import dns from 'node:dns';
import net from 'node:net';
import type {
  BankAccountState,
  FlatRunState,
  FlatTransferRow,
  FloodMode,
  FloodRunState,
  GuardBanRunState,
  GuardState,
  KickSyncMetrics,
  MigPyAccountProfile,
  MigPyAccountState,
  MigPyEndpointConfig,
  MigPyEngineSnapshot,
  MigPySessionPhase,
  ProtocolLogEntry,
  RoomDetails,
  RoomParticipant,
  RoomTextEvent,
  TargetOrder,
  VoteKickConfig,
  VoteKickRunState,
  VoteTimerState,
} from '../types.ts';
import {
  MIGPY_OPCODES,
  OPCODE_NAMES,
  buildAuthenticatedEnvelopeV4,
  computeTransferSecurityToken,
  decodeAppEventJson,
  decodeProtobufEntries,
  encodeAppFrameProtobuf,
  encodeEnvelopeV4,
  encodeHelloBody,
  encodeHelloProofBody,
  encodeKickCommandBody,
  encodePingBody,
  encodeRoomMessageBody,
  encodeRoomRefBody,
  encodeRoutingToken,
  encodeSlashCommandProtobuf,
  formatOpcodeHex,
  parseProtobufMap,
  parseRoomStateMembers,
  redactLogPayload,
} from './migPyProtocol.ts';

const MAX_LOGS = 80;
const MAX_ROOM_EVENTS = 50;
const MAX_TARGET_LIST = 10;

interface PendingJoinRequest {
  roomId: string;
  resolve: (ok: boolean) => void;
  timeoutTimer: ReturnType<typeof setTimeout>;
}

interface InternalAccount {
  id: string;
  slotIndex: number | null;
  username: string;
  password: string;
  invisible: boolean;
  phase: MigPySessionPhase;
  token: string | null;
  tokenType: string;
  refreshToken: string | null;
  tokenExpiresAtMs: number | null;
  loginCookies: Record<string, string>;
  loginHeaders: Record<string, string>;
  refreshTimer: ReturnType<typeof setTimeout> | null;
  udpSocket: dgram.Socket | null;
  udpSessionId: bigint | null;
  userId: string;
  sessionKey: Buffer | null;
  sessionKeyObject?: crypto.KeyObject | null;
  clientNonce: Buffer;
  sequence: number;
  authRetryCount: number;
  reconnectAttempt: number;
  autoReconnect: boolean;
  manualDisconnect: boolean;
  authTimer: ReturnType<typeof setTimeout> | null;
  handshakeResendTimer?: ReturnType<typeof setInterval> | null;
  lastHelloEnv?: Buffer | null;
  lastProofEnv?: Buffer | null;
  reconnectTimer: ReturnType<typeof setTimeout> | null;
  heartbeatTimer: ReturnType<typeof setInterval> | null;
  watchdogTimer: ReturnType<typeof setInterval> | null;
  lastIncomingAtMs: number | null;
  lastPingSentPerfMs: number | null;
  lastPingSentWallMs?: number | null;
  lastPingSentAt: string | null;
  lastPongAt: string | null;
  latencyMs: number | null;
  rttSamplesMs?: number[];
  rttMinMs?: number | null;
  rttAvgMs?: number | null;
  jitterMs?: number | null;
  lastRttUpdatedAtMs?: number | null;
  clockSkewMs?: number | null;
  clockSkewRttMs?: number | null;
  clockSkewUpdatedAtMs?: number | null;
  pingWindow?: boolean[];
  packetLossPct?: number | null;
  udpSendErrors?: number;
  pingTimeoutTimer?: ReturnType<typeof setTimeout> | null;
  udpConnected?: boolean;
  udpConnectedTarget?: string | null;
  udpConnectedHost?: string | null;
  udpConnectedPort?: number | null;
  udpConnecting?: boolean;
  defaultSendErrHandler?: ((err?: Error | null) => void) | null;
  lastAutoPingAtMs?: number | null;
  joinedRooms: Set<string>;
  desiredRooms: Set<string>;
  activeRoom: string | null;
  joinQueue: string[];
  pendingJoin: PendingJoinRequest | null;
  joinDelayTimer: ReturnType<typeof setTimeout> | null;
  leaveDelayTimer: ReturnType<typeof setTimeout> | null;
  joinGeneration: number;
  cooldownUntilByRoom: Map<string, number>;
  leftCooldownUntilByRoom: Map<string, number>;
  balance: number;
  lastError: string | null;
  lastErrorCode: string | null;
  lastErrorAtMs?: number;
  lastRecvLabel?: string;
  lastRecvAtMs?: number;
  profile: MigPyAccountProfile | null;
  messagesSent: number;
  kicksSent: number;
  lastKickTarget?: string;
  lastKickRoomId?: string;
  lastKickTargetAtMs?: number;
  lastKickTargetAmbiguousUntilMs?: number;
  lastAutoRejoinAtMs?: number;
  lastAutoSessionRefreshAtMs?: number;
  refreshInFlight?: Promise<boolean> | null;
  pendingKickRetryTimer?: ReturnType<typeof setTimeout> | null;
  pendingKickSeq?: number | null;
  pendingKickRunId?: number | null;
  cachedRoutingToken?: {
    sessionId: bigint;
    sessionKey: Buffer;
    userId: string;
    roomId: string;
    token: Buffer;
    refreshAfterMs: number;
  } | null;
  connectedAt: string | null;
}

function nowIso(): string {
  return new Date().toISOString();
}

function getPerfNow(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitPreciseMs(
  ms: number,
  shouldCancel: () => boolean,
  anchorStartNs?: bigint
): Promise<void> {
  if (!Number.isFinite(ms) || ms <= 0 || shouldCancel()) return;
  const startNs = anchorStartNs ?? process.hrtime.bigint();
  const targetNs = startNs + BigInt(Math.max(0, Math.round(ms * 1_000_000)));
  let shortYields = 0;

  while (!shouldCancel()) {
    const remainingNs = targetNs - process.hrtime.bigint();
    if (remainingNs <= 0n) break;
    const remainingMs = Number(remainingNs) / 1_000_000;
    if (remainingMs <= 1.5) {
      // Always yield to libuv poll phase (HTTP/WS/UDP) — never block the event loop with a CPU spin
      shortYields += 1;
      if (shortYields >= 2) {
        if (remainingMs > 0.5) await sleep(1);
        break;
      }
      await new Promise<void>((resolve) => setImmediate(resolve));
      continue;
    }
    const coarseMs = Math.min(25, Math.max(1, Math.floor(remainingMs - 1)));
    await sleep(coarseMs);
  }
}

function normalizeRestBaseUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, '').replace(/\/v1$/i, '');
  if (!trimmed) return 'https://api.migpy.com';
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  return `https://${trimmed}`;
}

const LOGIN_REQUEST_HEADERS: Record<string, string> = {
  'Content-Type': 'application/json',
  Accept: 'application/json',
};

const SESSION_HEADER_ALLOWLIST = new Set([
  'x-session-id',
  'x-csrf-token',
  'x-xsrf-token',
  'x-device-id',
  'x-client-id',
]);

function isExpiredOrDeletedSetCookie(entry: string): boolean {
  const parts = entry.split(';').slice(1);
  for (const rawAttr of parts) {
    const attr = rawAttr.trim();
    const eqIdx = attr.indexOf('=');
    if (eqIdx <= 0) continue;
    const attrName = attr.slice(0, eqIdx).trim().toLowerCase();
    const attrVal = attr.slice(eqIdx + 1).trim();
    if (attrName === 'max-age') {
      const maxAge = Number(attrVal);
      if (Number.isFinite(maxAge) && maxAge <= 0) return true;
    } else if (attrName === 'expires') {
      const expiresMs = Date.parse(attrVal);
      if (Number.isFinite(expiresMs) && expiresMs <= Date.now()) return true;
    }
  }
  return false;
}

function mergeSetCookies(
  existing: Record<string, string>,
  headers: Headers
): Record<string, string> {
  const cookies: Record<string, string> = { ...existing };
  const headersWithGetSetCookie = headers as Headers & { getSetCookie?: () => string[] };
  let rawCookies: string[] = [];
  if (typeof headersWithGetSetCookie.getSetCookie === 'function') {
    rawCookies = headersWithGetSetCookie.getSetCookie();
  } else {
    const combined = headers.get('set-cookie');
    if (combined) {
      rawCookies = combined.split(/,(?=[^;,\s]+=)/);
    }
  }
  for (const entry of rawCookies) {
    const firstPart = entry.split(';')[0]?.trim();
    if (!firstPart) continue;
    const eqIdx = firstPart.indexOf('=');
    if (eqIdx <= 0) continue;
    const name = firstPart.slice(0, eqIdx).trim();
    const val = firstPart.slice(eqIdx + 1).trim();
    if (!name) continue;
    if (!val || isExpiredOrDeletedSetCookie(entry)) {
      delete cookies[name];
    } else {
      cookies[name] = val;
    }
  }
  return cookies;
}

function extractSetCookies(headers: Headers): Record<string, string> {
  return mergeSetCookies({}, headers);
}

function formatCookieHeader(cookies: Record<string, string>): string {
  return Object.entries(cookies)
    .filter(([k, v]) => k.trim().length > 0 && typeof v === 'string' && v.length > 0)
    .map(([k, v]) => `${k}=${v}`)
    .join('; ');
}

function isSessionHeaderName(lowerName: string): boolean {
  return SESSION_HEADER_ALLOWLIST.has(lowerName);
}

function mergeHeadersCaseInsensitive(
  existing: Record<string, string>,
  incoming: Record<string, string>
): Record<string, string> {
  const merged: Record<string, string> = {};
  for (const [k, v] of Object.entries(existing)) {
    const lower = k.trim().toLowerCase();
    const val = typeof v === 'string' ? v.trim() : '';
    if (isSessionHeaderName(lower) && val) {
      merged[lower] = val;
    }
  }
  for (const [k, v] of Object.entries(incoming)) {
    const lower = k.trim().toLowerCase();
    const val = typeof v === 'string' ? v.trim() : '';
    if (isSessionHeaderName(lower) && val) {
      merged[lower] = val;
    }
  }
  return merged;
}

function extractSessionLoginHeaders(
  headers: Headers,
  dataObj?: Record<string, unknown>
): Record<string, string> {
  const out: Record<string, string> = {};
  headers.forEach((value, key) => {
    const lower = key.trim().toLowerCase();
    const trimmed = value.trim();
    if (isSessionHeaderName(lower) && trimmed) {
      out[lower] = trimmed;
    }
  });
  if (dataObj) {
    if (typeof dataObj.sessionId === 'string' && dataObj.sessionId.trim() && !out['x-session-id']) {
      out['x-session-id'] = dataObj.sessionId.trim();
    }
    if (typeof dataObj.csrfToken === 'string' && dataObj.csrfToken.trim() && !out['x-csrf-token']) {
      out['x-csrf-token'] = dataObj.csrfToken.trim();
    }
  }
  return out;
}

function normalizeAuthorizationHeader(token: string, tokenType?: string): string {
  const rawScheme = tokenType?.trim() || 'Bearer';
  const normalizedScheme = rawScheme.toLowerCase() === 'bearer' ? 'Bearer' : rawScheme;
  let cleanToken = token.trim();
  while (true) {
    const match = cleanToken.match(/^([A-Za-z]+)\s+(.+)$/);
    if (!match) break;
    const prefix = match[1].toLowerCase();
    if (prefix === 'bearer' || prefix === normalizedScheme.toLowerCase()) {
      cleanToken = match[2].trim();
    } else {
      break;
    }
  }
  return `${normalizedScheme} ${cleanToken}`;
}

function buildRestAuthHeaders(params: {
  token: string | null;
  tokenType?: string;
  cookies?: Record<string, string>;
  loginHeaders?: Record<string, string>;
  hasJsonBody?: boolean;
}): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: 'application/json',
  };
  if (params.hasJsonBody) {
    headers['Content-Type'] = 'application/json';
  }
  if (params.loginHeaders) {
    const cleanSessionHeaders = mergeHeadersCaseInsensitive({}, params.loginHeaders);
    for (const [lower, val] of Object.entries(cleanSessionHeaders)) {
      headers[lower] = val;
    }
  }
  if (params.token && params.token.trim()) {
    headers.Authorization = normalizeAuthorizationHeader(params.token, params.tokenType);
  }
  if (params.cookies) {
    const cookieStr = formatCookieHeader(params.cookies);
    if (cookieStr) {
      headers.Cookie = cookieStr;
    }
  }
  return headers;
}

function extractJwtSubject(jwt: string): string | null {
  const parts = jwt.split('.');
  if (parts.length !== 3 || !parts[1]) return null;
  try {
    const decoded = Buffer.from(parts[1], 'base64url').toString('utf8');
    const parsed = JSON.parse(decoded) as Record<string, unknown>;
    if (typeof parsed.username === 'string' && parsed.username.trim()) {
      return parsed.username.trim();
    }
    if (typeof parsed.sub === 'string' && parsed.sub.trim()) {
      return parsed.sub.trim();
    }
  } catch {
    // ignore malformed JWT payload
  }
  return null;
}

function parseNumericBalance(obj: Record<string, unknown>): number {
  const nestedUser = obj.user && typeof obj.user === 'object' ? (obj.user as Record<string, unknown>) : null;
  const nestedWallet = obj.wallet && typeof obj.wallet === 'object' ? (obj.wallet as Record<string, unknown>) : null;
  const nestedProfile = obj.profile && typeof obj.profile === 'object' ? (obj.profile as Record<string, unknown>) : null;
  const candidates = [
    obj.credit,
    obj.credits,
    obj.balance,
    obj.balanceAfter,
    obj.coins,
    nestedWallet?.balance,
    nestedWallet?.credit,
    nestedWallet?.credits,
    nestedUser?.credit,
    nestedUser?.credits,
    nestedUser?.balance,
    nestedProfile?.credit,
    nestedProfile?.balance,
  ];
  for (const raw of candidates) {
    if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
    if (typeof raw === 'string' && raw.trim() !== '') {
      const parsed = Number.parseFloat(raw);
      if (Number.isFinite(parsed)) return parsed;
    }
  }
  return 0;
}

const USERNAME_COLLATOR = new Intl.Collator(undefined, {
  numeric: true,
  sensitivity: 'base',
});

function compareUsernames(a: string, b: string): number {
  return USERNAME_COLLATOR.compare(a, b) || (a < b ? -1 : a > b ? 1 : 0);
}

function orderTargets(list: string[], order: TargetOrder): string[] {
  const arr = [...list];
  if (order === 'ascending') {
    return arr.sort(compareUsernames);
  }
  if (order === 'descending') {
    return arr.sort((a, b) => compareUsernames(b, a));
  }
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    const tmp = arr[i];
    arr[i] = arr[j];
    arr[j] = tmp;
  }
  return arr;
}

export class MigPyEngine {
  private readonly engineInstanceId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  private destroyed = false;
  private snapshotSeq = 0;
  private listeners = new Set<(snapshot: MigPyEngineSnapshot) => void>();
  private broadcastTimer: ReturnType<typeof setTimeout> | null = null;
  private fastBroadcastTimer: ReturnType<typeof setTimeout> | null = null;

  private config: MigPyEndpointConfig = {
    restBaseUrl: normalizeRestBaseUrl('https://api.migpy.com'),
    udpHost: 'gateway.migpy.com',
    udpPort: 9191,
    authTimeoutMs: 10_000,
    authMaxRetries: 3,
    heartbeatIntervalMs: 15_000,
    watchdogCheckMs: 10_000,
    watchdogTimeoutMs: 90_000,
    joinTimeoutMs: 10_000,
  };

  private accounts = new Map<string, InternalAccount>();
  private rooms = new Map<string, RoomDetails>();
  private roomEvents: RoomTextEvent[] = [];
  private logs: ProtocolLogEntry[] = [];

  private voteKickConfig: VoteKickConfig = {
    roomId: '',
    timerKickAllMs: 2000,
    kickLimitPerSec: 50,
    delaySocketMs: 1,
    delayTargetMs: 0,
    delayMs: 0,
    loopCount: 120,
    targetOrder: 'ascending',
    kickMethod: 'burst',
    targets: [],
    whitelist: [],
    suicideEnabled: false,
    suicideCount: 1,
    autoKickLoop: false,
    autoDelay: false,
  };

  private voteKickRun: VoteKickRunState = {
    running: false,
    sent: 0,
    succeeded: 0,
    failed: 0,
    currentLoop: 0,
    totalLoops: 0,
    startedAt: null,
    lastResult: null,
  };
  private cancelVoteKick = false;
  private voteKickRunId = 0;
  private voteKickRunServerError: string | null = null;
  private adaptiveWavePenaltyMs = 0;
  private adaptiveThrottleHitsInLoop = 0;
  private kickCooldownUntilByAcc = new Map<string, number>();
  private kickThrottleStreakByAcc = new Map<string, number>();
  private kickThrottleAccIdsInBurst = new Set<string>();
  private kickSkipTargetUntilByAcc = new Map<string, number>();
  private counterVoteThreats = new Map<string, { username: string; lastAtMs: number; score: number }>();
  private kickedTargets = new Map<string, string>();
  private kickAttemptedByRoom = new Map<string, Set<string>>();
  private targetAbsentSocketsByRoom = new Map<string, Set<string>>();
  private canonicalRoomIdByKey = new Map<string, string>();
  private duelVerifyEpoch = 0;
  private duelRosterVerifyInFlight = false;
  private duelPostRunVerifyTimer: ReturnType<typeof setTimeout> | null = null;
  private resolvedUdpHost: { host: string; ip: string; expiresAtMs: number } | null = null;
  private udpHostResolveInFlight = false;

  private voteTimerRunSeq = 1;
  private voteTimer: VoteTimerState = {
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
  };
  private voteTimerDeadlinePerfMs: number | null = null;
  private voteTimerDetectedWallMs: number | null = null;
  private voteTimerPacketTsMs: number | null = null;
  private voteTimerTriggerTimer: ReturnType<typeof setTimeout> | null = null;
  private voteTimerEndTimer: ReturnType<typeof setTimeout> | null = null;
  private voteTimerEpoch = 0;
  private clockSkewSamples: Array<{
    offsetMs: number;
    rttMs: number;
    source: 'pong' | 'packet';
    atMs: number;
  }> = [];
  private lastDetectedVoteKey = '';
  private lastDetectedVoteAtMs = 0;
  private lastVoteRoomTargetKey = '';
  private lastVoteStartedAtMs = 0;
  private lastVoteInitialMs = 0;
  private activeEnemyVoteOnSquad = new Map<
    string,
    { username: string; roomId: string; roomKey: string; expiresAtMs: number }
  >();
  private lastAutoSuicideAtByRoomTarget = new Map<string, number>();
  private autoSuicidedTargetsByRoom = new Map<string, Set<string>>();
  private suicideVotedSocketsByRoomTarget = new Map<string, Set<string>>();
  private autoSuicideRetryTimers = new Map<string, ReturnType<typeof setTimeout>>();

  private bankToken: string | null = null;
  private bankTokenType = 'Bearer';
  private bankRefreshToken: string | null = null;
  private bankCookies: Record<string, string> = {};
  private bankHeaders: Record<string, string> = {};
  private bankPassword: string | null = null;
  private bankRefreshTimer: ReturnType<typeof setTimeout> | null = null;
  private bankState: BankAccountState = {
    loggedIn: false,
    username: '',
    balance: 0,
    lastError: null,
  };

  private flatRun: FlatRunState = {
    running: false,
    statusText: 'Bank belum login.',
    totalCount: 0,
    processedCount: 0,
    sentCount: 0,
    successCount: 0,
    failCount: 0,
    rows: [],
  };

  private floodRun: FloodRunState = {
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
  };
  private cancelFlood = false;
  private floodRunId = 0;
  private floodAbortCallbacks = new Set<() => void>();

  private guardAccount: InternalAccount | null = null;
  private guardRoomId = '';
  private guardKickDelayMs = 2;
  private guardAutoKickOnEnter = false;
  private guardRoomUsers: RoomParticipant[] = [];
  private guardTargets: string[] = [];
  private guardFilters: string[] = [];
  private guardKnownIdenticalTemplates = new Set<string>();
  private guardKickAttemptedAtByUser = new Map<string, number>();
  private guardAutoScanInFlight = false;
  private guardPendingAutoRescan = false;
  private guardKickInFlight = false;
  private guardPendingKick = false;
  private guardPendingForceKick = false;
  private guardVerifyTimer: ReturnType<typeof setTimeout> | null = null;
  private guardWatcherEpoch = 0;
  private guardWatcherRunning = false;
  private guardLastFetchRateLimited = false;
  private guardLastRosterLower = new Set<string>();
  private guardRosterSeeded = false;
  private guardLastKickSentPerfMs = 0;
  private guardRecentEnterKickAtByUser = new Map<string, number>();
  private guardRecentAutoScanAtByActor = new Map<string, number>();
  private guardForceKickEnteredUsers = new Map<string, string>();
  private guardDismissedAutoTargets = new Set<string>();
  private guardListEpoch = 0;
  private guardSessionSeq = 0;
  private guardWatcherFetchInFlight = false;
  private inFlightRoomUsers = new Map<string, Promise<RoomDetails>>();
  private guardBanRunId = 0;
  private guardBanCancel = false;
  private guardBanRun: GuardBanRunState = {
    running: false,
    action: null,
    roomId: '',
    totalCount: 0,
    sentCount: 0,
    failedCount: 0,
    currentTarget: null,
    statusText: 'Siap.',
  };

  public subscribe(listener: (snapshot: MigPyEngineSnapshot) => void): () => void {
    this.listeners.add(listener);
    listener(this.getSnapshot());
    return () => {
      this.listeners.delete(listener);
    };
  }

  private scheduleEmit(delayMs = 260): void {
    if (this.destroyed || this.listeners.size === 0 || this.broadcastTimer || this.fastBroadcastTimer) return;
    this.broadcastTimer = setTimeout(() => {
      this.broadcastTimer = null;
      if (this.destroyed || this.listeners.size === 0) return;
      const snap = this.getSnapshot();
      for (const listener of this.listeners) {
        try {
          listener(snap);
        } catch {
          // ignore
        }
      }
    }, delayMs);
  }

  private scheduleFastEmit(delayMs = 80): void {
    if (this.destroyed || this.listeners.size === 0) return;
    if (this.broadcastTimer) {
      clearTimeout(this.broadcastTimer);
      this.broadcastTimer = null;
    }
    if (this.fastBroadcastTimer) return;
    const effectiveDelay = this.voteKickRun.running ? Math.max(200, delayMs) : Math.max(50, delayMs);
    this.fastBroadcastTimer = setTimeout(() => {
      this.fastBroadcastTimer = null;
      if (this.destroyed || this.listeners.size === 0) return;
      const snap = this.getSnapshot();
      for (const listener of this.listeners) {
        try {
          listener(snap);
        } catch {
          // ignore
        }
      }
    }, effectiveDelay);
  }

  private emitNow(): void {
    if (this.broadcastTimer) {
      clearTimeout(this.broadcastTimer);
      this.broadcastTimer = null;
    }
    if (this.fastBroadcastTimer) {
      clearTimeout(this.fastBroadcastTimer);
      this.fastBroadcastTimer = null;
    }
    if (this.destroyed || this.listeners.size === 0) return;
    const snap = this.getSnapshot();
    for (const listener of this.listeners) {
      try {
        listener(snap);
      } catch {
        // ignore
      }
    }
  }

  private addLog(params: {
    direction: ProtocolLogEntry['direction'];
    accountId: string;
    username: string;
    channel: ProtocolLogEntry['channel'];
    opcode?: number;
    frameType: string;
    payload: unknown;
    silent?: boolean;
  }): void {
    const entry: ProtocolLogEntry = {
      id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
      timestamp: nowIso(),
      direction: params.direction,
      accountId: params.accountId,
      username: params.username,
      channel: params.channel,
      opcodeHex: params.opcode !== undefined ? formatOpcodeHex(params.opcode) : undefined,
      frameType: params.frameType,
      payload: redactLogPayload(params.payload),
    };
    this.logs.unshift(entry);
    if (this.logs.length > MAX_LOGS) {
      this.logs.length = MAX_LOGS;
    }
  }

  private addRoomEvent(event: Omit<RoomTextEvent, 'id' | 'timestamp'>): void {
    this.roomEvents.unshift({
      ...event,
      id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
      timestamp: nowIso(),
    });
    if (this.roomEvents.length > MAX_ROOM_EVENTS) {
      this.roomEvents.length = MAX_ROOM_EVENTS;
    }
  }

  private mapAccountState(a: InternalAccount, now = Date.now()): MigPyAccountState {
    const cooldownObj: Record<string, number> = {};
    for (const [rm, until] of a.cooldownUntilByRoom.entries()) {
      if (until > now) cooldownObj[rm] = until;
    }
    return {
      id: a.id,
      slotIndex: a.slotIndex,
      username: a.username,
      invisible: a.invisible,
      phase: a.phase,
      hasToken: Boolean(a.token),
      hasRefreshToken: Boolean(a.refreshToken),
      tokenExpiresAtMs: a.tokenExpiresAtMs,
      udpSessionId: a.udpSessionId !== null ? a.udpSessionId.toString() : null,
      joinedRooms: Array.from(a.joinedRooms),
      activeRoom: a.activeRoom,
      balance: a.balance,
      lastError: a.lastError,
      lastErrorCode: a.lastErrorCode,
      lastPingSentAt: a.lastPingSentAt,
      lastPongAt: a.lastPongAt,
      lastIncomingAtMs: a.lastIncomingAtMs,
      latencyMs: a.latencyMs,
      rttMinMs: a.rttMinMs ?? null,
      rttAvgMs: a.rttAvgMs ?? null,
      jitterMs: a.jitterMs ?? null,
      clockSkewMs: a.clockSkewMs ?? null,
      packetLossPct: a.packetLossPct ?? null,
      reconnectAttempt: a.reconnectAttempt,
      authRetryCount: a.authRetryCount,
      autoReconnect: a.autoReconnect,
      cooldownUntilByRoom: cooldownObj,
      profile: a.profile,
      messagesSent: a.messagesSent,
      kicksSent: a.kicksSent,
      connectedAt: a.connectedAt,
    };
  }

  public getSnapshot(options?: {
    includeLogs?: boolean;
    includeRoomEvents?: boolean;
  }): MigPyEngineSnapshot {
    this.snapshotSeq += 1;
    const snapshotNowMs = Date.now();
    const accountList: MigPyAccountState[] = Array.from(this.accounts.values())
      .sort((a, b) => (a.slotIndex ?? 999) - (b.slotIndex ?? 999) || a.username.localeCompare(b.username))
      .map((a) => this.mapAccountState(a, snapshotNowMs));

    const roomsObj: Record<string, RoomDetails> = {};
    for (const [k, v] of this.rooms.entries()) {
      roomsObj[k] = {
        ...v,
        users: [...v.users],
      };
    }

    return {
      engineInstanceId: this.engineInstanceId,
      snapshotSeq: this.snapshotSeq,
      serverTimeMs: snapshotNowMs,
      config: { ...this.config },
      accounts: accountList,
      rooms: roomsObj,
      roomEvents: options?.includeRoomEvents ? [...this.roomEvents] : [],
      voteKickConfig: {
        ...this.voteKickConfig,
        targets: [...this.voteKickConfig.targets],
        whitelist: [...this.voteKickConfig.whitelist],
      },
      voteKickRun: { ...this.voteKickRun },
      voteTimer: this.getVoteTimerSnapshot(snapshotNowMs),
      kickSync: this.getKickSyncMetrics(this.voteKickConfig.roomId),
      kickedTargets: Array.from(this.kickedTargets.values()),
      bank: { ...this.bankState },
      flatRun: {
        ...this.flatRun,
        rows: this.flatRun.rows.map((r) => ({ ...r })),
      },
      floodRun: { ...this.floodRun },
      guard: this.getGuardSnapshot(),
      logs: options?.includeLogs ? [...this.logs] : [],
    };
  }

  public updateConfig(patch: Partial<MigPyEndpointConfig>): MigPyEndpointConfig {
    if (typeof patch.restBaseUrl === 'string' && patch.restBaseUrl.trim()) {
      this.config.restBaseUrl = normalizeRestBaseUrl(patch.restBaseUrl);
    }
    if (typeof patch.udpHost === 'string' && patch.udpHost.trim()) {
      const nextHost = patch.udpHost.trim();
      if (nextHost !== this.config.udpHost) {
        this.config.udpHost = nextHost;
        this.resolvedUdpHost = null;
        this.ensureResolvedUdpHost();
      }
    }
    if (typeof patch.udpPort === 'number' && Number.isFinite(patch.udpPort)) {
      this.config.udpPort = Math.max(1, Math.min(65535, Math.floor(patch.udpPort)));
    }
    if (typeof patch.authTimeoutMs === 'number' && Number.isFinite(patch.authTimeoutMs)) {
      this.config.authTimeoutMs = Math.max(3000, Math.min(60000, Math.floor(patch.authTimeoutMs)));
    }
    if (typeof patch.heartbeatIntervalMs === 'number' && Number.isFinite(patch.heartbeatIntervalMs)) {
      this.config.heartbeatIntervalMs = Math.max(5000, Math.min(120000, Math.floor(patch.heartbeatIntervalMs)));
    }
    if (typeof patch.watchdogTimeoutMs === 'number' && Number.isFinite(patch.watchdogTimeoutMs)) {
      this.config.watchdogTimeoutMs = Math.max(15000, Math.min(300000, Math.floor(patch.watchdogTimeoutMs)));
    }
    if (typeof patch.joinTimeoutMs === 'number' && Number.isFinite(patch.joinTimeoutMs)) {
      this.config.joinTimeoutMs = Math.max(3000, Math.min(30000, Math.floor(patch.joinTimeoutMs)));
    }
    this.emitNow();
    return { ...this.config };
  }

  private getOrCreateAccount(params: {
    username: string;
    password: string;
    invisible?: boolean;
    slotIndex?: number | null;
  }): InternalAccount {
    const cleanUser = params.username.trim();
    if (!cleanUser) throw new Error('Username wajib diisi.');
    if (params.slotIndex !== undefined && params.slotIndex !== null) {
      for (const [otherId, other] of Array.from(this.accounts.entries())) {
        if (
          other.slotIndex === params.slotIndex &&
          other.username.toLowerCase() !== cleanUser.toLowerCase()
        ) {
          if (other.phase === 'disconnected' || other.phase === 'error') {
            this.accounts.delete(otherId);
          } else {
            other.slotIndex = null;
          }
        }
      }
    }
    const existing = Array.from(this.accounts.values()).find(
      (a) => a.username.toLowerCase() === cleanUser.toLowerCase()
    );
    if (existing) {
      existing.password = params.password;
      existing.invisible = Boolean(params.invisible);
      if (params.slotIndex !== undefined) {
        existing.slotIndex = params.slotIndex;
      }
      return existing;
    }
    const id = `acc-${cleanUser.toLowerCase().replace(/[^a-z0-9_-]/g, '')}-${crypto.randomBytes(3).toString('hex')}`;
    const acc: InternalAccount = {
      id,
      slotIndex: params.slotIndex ?? null,
      username: cleanUser,
      password: params.password,
      invisible: Boolean(params.invisible),
      phase: 'disconnected',
      token: null,
      tokenType: 'Bearer',
      refreshToken: null,
      tokenExpiresAtMs: null,
      loginCookies: {},
      loginHeaders: {},
      refreshTimer: null,
      udpSocket: null,
      udpSessionId: null,
      userId: cleanUser,
      sessionKey: null,
      sessionKeyObject: null,
      clientNonce: crypto.randomBytes(16),
      sequence: 1,
      authRetryCount: 0,
      reconnectAttempt: 0,
      autoReconnect: true,
      manualDisconnect: false,
      authTimer: null,
      reconnectTimer: null,
      heartbeatTimer: null,
      watchdogTimer: null,
      lastIncomingAtMs: null,
      lastPingSentPerfMs: null,
      lastPingSentAt: null,
      lastPongAt: null,
      latencyMs: null,
      joinedRooms: new Set(),
      desiredRooms: new Set(),
      activeRoom: null,
      joinQueue: [],
      pendingJoin: null,
      joinDelayTimer: null,
      leaveDelayTimer: null,
      joinGeneration: 0,
      cooldownUntilByRoom: new Map(),
      leftCooldownUntilByRoom: new Map(),
      balance: 0,
      lastError: null,
      lastErrorCode: null,
      profile: null,
      messagesSent: 0,
      kicksSent: 0,
      connectedAt: null,
    };
    this.accounts.set(id, acc);
    return acc;
  }

  private async restLoginCall(username: string, password: string, invisible = false): Promise<{
    token: string;
    tokenType: string;
    refreshToken: string | null;
    expiresIn: number;
    confirmedUser: string;
    balance: number;
    data: Record<string, unknown>;
    cookies: Record<string, string>;
    headers: Record<string, string>;
  }> {
    const loginUrl = `${this.config.restBaseUrl}/v1/login`;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 15_000);
    let httpStatus = 0;
    let responseData: Record<string, unknown>;
    let responseCookies: Record<string, string> = {};
    let responseHeadersObj: Headers | null = null;
    try {
      const res = await fetch(loginUrl, {
        method: 'POST',
        headers: LOGIN_REQUEST_HEADERS,
        body: JSON.stringify({ username, password, invisible }),
        signal: controller.signal,
      });
      clearTimeout(timeout);
      httpStatus = res.status;
      responseHeadersObj = res.headers;
      responseCookies = extractSetCookies(res.headers);
      responseData = (await res.json()) as Record<string, unknown>;
    } catch (err) {
      clearTimeout(timeout);
      const msg =
        err instanceof Error && err.name === 'AbortError'
          ? 'Timeout koneksi REST API saat login.'
          : `Gagal menghubungi REST API (${(err as Error).message}).`;
      throw new Error(msg);
    }

    const dataObj = (responseData.data && typeof responseData.data === 'object'
      ? responseData.data
      : {}) as Record<string, unknown>;

    if (httpStatus >= 400 || responseData.error || responseData.status !== 'success') {
      const errCode = typeof responseData.error === 'string' ? responseData.error : `HTTP_${httpStatus}`;
      const serverMsg =
        typeof dataObj.message === 'string' && dataObj.message.trim()
          ? dataObj.message.trim()
          : `Login REST gagal (${errCode}).`;
      const err = new Error(serverMsg) as Error & { code?: string };
      err.code = errCode;
      throw err;
    }

    const token = typeof dataObj.token === 'string' ? dataObj.token : '';
    if (!token) {
      throw new Error('Server REST tidak mengembalikan access token.');
    }
    const tokenType =
      typeof dataObj.tokenType === 'string' && dataObj.tokenType.trim()
        ? dataObj.tokenType.trim()
        : 'Bearer';
    const refreshToken = typeof dataObj.refreshToken === 'string' ? dataObj.refreshToken : null;
    const expiresIn =
      typeof dataObj.expiresIn === 'number' && Number.isFinite(dataObj.expiresIn)
        ? dataObj.expiresIn
        : 300;
    const confirmedUser =
      typeof dataObj.username === 'string' && dataObj.username.trim()
        ? dataObj.username.trim()
        : username;
    const balance = parseNumericBalance(dataObj);
    const sessionHeaders = responseHeadersObj
      ? extractSessionLoginHeaders(responseHeadersObj, dataObj)
      : {};
    return {
      token,
      tokenType,
      refreshToken,
      expiresIn,
      confirmedUser,
      balance,
      data: dataObj,
      cookies: responseCookies,
      headers: sessionHeaders,
    };
  }

  public async loginAccount(params: {
    username: string;
    password: string;
    invisible?: boolean;
    slotIndex?: number | null;
    connectUdp?: boolean;
    suppressEmit?: boolean;
  }): Promise<MigPyAccountState> {
    const acc = this.getOrCreateAccount(params);
    acc.manualDisconnect = false;
    acc.autoReconnect = true;
    acc.lastError = null;
    acc.lastErrorCode = null;
    acc.phase = 'rest_logging_in';
    if (params.suppressEmit) {
      this.scheduleFastEmit(25);
    } else {
      this.emitNow();
    }

    this.addLog({
      direction: 'rest',
      accountId: acc.id,
      username: acc.username,
      channel: 'REST',
      frameType: 'POST /v1/login',
      payload: {
        url: `${this.config.restBaseUrl}/v1/login`,
        username: acc.username,
        password: acc.password,
        invisible: acc.invisible,
      },
    });

    try {
      const res = await this.restLoginCall(acc.username, acc.password, acc.invisible);
      acc.username = res.confirmedUser;
      acc.userId = res.confirmedUser;
      acc.token = res.token;
      acc.tokenType = res.tokenType;
      acc.refreshToken = res.refreshToken;
      acc.tokenExpiresAtMs = Date.now() + res.expiresIn * 1000;
      acc.loginCookies = res.cookies;
      acc.loginHeaders = res.headers;
      acc.balance = res.balance;
      acc.profile = {
        level: typeof res.data.userLevel === 'number' ? res.data.userLevel : typeof res.data.level === 'number' ? res.data.level : undefined,
        credits: res.balance,
        avatar:
          typeof res.data.avatar === 'string'
            ? res.data.avatar
            : res.data.avatar && typeof res.data.avatar === 'object'
              ? String((res.data.avatar as Record<string, unknown>).path ?? '')
              : undefined,
        presence: typeof res.data.presence === 'string' ? res.data.presence : undefined,
        role: typeof res.data.role === 'string' ? res.data.role : undefined,
      };

      this.addLog({
        direction: 'recv',
        accountId: acc.id,
        username: acc.username,
        channel: 'REST',
        frameType: 'POST /v1/login -> success',
        payload: {
          status: 'success',
          username: acc.username,
          balance: acc.balance,
          expiresIn: res.expiresIn,
          tokenType: acc.tokenType,
          cookieCount: Object.keys(acc.loginCookies).length,
          loginHeaderKeys: Object.keys(acc.loginHeaders),
          token: '[REDACTED]',
        },
      });

      this.scheduleTokenRefresh(acc, res.expiresIn);

      if (params.connectUdp !== false) {
        this.startUdpHandshake(acc, 0, Boolean(params.suppressEmit));
      } else {
        acc.phase = 'disconnected';
      }

      if (params.suppressEmit) {
        this.scheduleFastEmit(25);
      } else {
        this.emitNow();
      }
      return this.mapAccountState(acc);
    } catch (err) {
      const typedErr = err as Error & { code?: string };
      acc.phase = 'error';
      acc.lastError = typedErr.message;
      acc.lastErrorCode = typedErr.code || 'REST_LOGIN_FAILED';
      acc.token = null;
      acc.tokenType = 'Bearer';
      acc.refreshToken = null;
      acc.loginCookies = {};
      acc.loginHeaders = {};
      this.addLog({
        direction: 'recv',
        accountId: acc.id,
        username: acc.username,
        channel: 'REST',
        frameType: `POST /v1/login -> ${acc.lastErrorCode}`,
        payload: { error: acc.lastErrorCode, message: typedErr.message },
      });
      if (params.suppressEmit) {
        this.scheduleFastEmit(25);
      } else {
        this.emitNow();
      }
      throw err;
    }
  }

  public async loginSlotsBatch(
    slots: Array<{ slotIndex: number; username: string; password: string; invisible?: boolean }>,
    options?: { maxSlots?: number | null }
  ): Promise<{ succeeded: number; failed: Array<{ username: string; error: string }> }> {
    const valid = slots.filter((s) => s.username.trim() && s.password);
    if (valid.length === 0) {
      throw new Error('Isi minimal 1 username dan password.');
    }

    const seenUsers = new Set<string>();
    const uniqueSlots: Array<{ slotIndex: number; username: string; password: string; invisible?: boolean }> = [];
    const maxSlots = options?.maxSlots === undefined ? 10 : options.maxSlots;
    for (const slot of valid) {
      if (maxSlots !== null && uniqueSlots.length >= maxSlots) break;
      const cleanUser = slot.username.trim();
      const lower = cleanUser.toLowerCase();
      if (seenUsers.has(lower)) continue;
      seenUsers.add(lower);
      uniqueSlots.push({
        ...slot,
        username: cleanUser,
      });
    }

    const tasks = uniqueSlots.map(async (slot, idx) => {
      if (idx > 0) {
        await new Promise<void>((resolve) => setTimeout(resolve, idx * 65));
      }
      return this.loginAccount({
        username: slot.username,
        password: slot.password,
        invisible: Boolean(slot.invisible),
        slotIndex: slot.slotIndex,
        connectUdp: true,
        suppressEmit: true,
      });
    });
    this.emitNow();

    const results = await Promise.allSettled(tasks);
    let succeeded = 0;
    const failed: Array<{ username: string; error: string }> = [];
    results.forEach((res, idx) => {
      if (res.status === 'fulfilled') {
        succeeded += 1;
      } else {
        failed.push({
          username: uniqueSlots[idx].username,
          error: res.reason instanceof Error ? res.reason.message : String(res.reason ?? 'Login gagal.'),
        });
      }
    });

    this.emitNow();
    return { succeeded, failed };
  }

  private scheduleTokenRefresh(acc: InternalAccount, expiresInSec: number): void {
    if (acc.refreshTimer) {
      clearTimeout(acc.refreshTimer);
      acc.refreshTimer = null;
    }
    if (this.destroyed || !acc.refreshToken) return;
    const refreshDelayMs = Math.max(15_000, Math.round(expiresInSec * 0.75 * 1000));
    acc.refreshTimer = setTimeout(() => {
      acc.refreshTimer = null;
      if (this.destroyed) return;
      void this.refreshAccountToken(acc.id).catch(() => {});
    }, refreshDelayMs);
  }

  public async refreshAccountToken(accountId: string): Promise<void> {
    const acc = accountId === 'guard' ? this.guardAccount : this.accounts.get(accountId);
    if (!acc) throw new Error('Akun tidak ditemukan.');
    if (!acc.refreshToken) throw new Error('Refresh token tidak tersedia.');

    const candidates = [`${this.config.restBaseUrl}/v1/refresh`, `${this.config.restBaseUrl}/v1/auth/refresh`];
    let lastErrMsg = 'Gagal refresh token.';

    for (const url of candidates) {
      try {
        const res = await fetch(url, {
          method: 'POST',
          headers: buildRestAuthHeaders({
            token: acc.token,
            tokenType: acc.tokenType,
            cookies: acc.loginCookies,
            loginHeaders: acc.loginHeaders,
            hasJsonBody: true,
          }),
          body: JSON.stringify({ refreshToken: acc.refreshToken }),
        });
        const body = (await res.json()) as Record<string, unknown>;
        const data = (body.data && typeof body.data === 'object' ? body.data : {}) as Record<string, unknown>;
        if (res.ok) {
          acc.loginCookies = mergeSetCookies(acc.loginCookies, res.headers);
          const newSessionHeaders = extractSessionLoginHeaders(res.headers, data);
          if (Object.keys(newSessionHeaders).length > 0) {
            acc.loginHeaders = mergeHeadersCaseInsensitive(acc.loginHeaders, newSessionHeaders);
          }
        }
        if (res.ok && body.status === 'success' && typeof data.token === 'string') {
          acc.token = data.token;
          if (typeof data.tokenType === 'string' && data.tokenType.trim()) {
            acc.tokenType = data.tokenType.trim();
          }
          if (typeof data.refreshToken === 'string') acc.refreshToken = data.refreshToken;
          const expiresInSec =
            typeof data.expiresIn === 'number' && Number.isFinite(data.expiresIn) ? data.expiresIn : 300;
          acc.tokenExpiresAtMs = Date.now() + expiresInSec * 1000;
          this.invalidateRoutingToken(acc);
          this.scheduleTokenRefresh(acc, expiresInSec);
          this.emitNow();
          return;
        }
        lastErrMsg = typeof data.message === 'string' ? data.message : `Refresh gagal (${res.status})`;
        if (res.status !== 404) break;
      } catch (err) {
        lastErrMsg = (err as Error).message;
      }
    }
    throw new Error(lastErrMsg);
  }

  private clearUdpTimers(acc: InternalAccount): void {
    if (acc.authTimer) {
      clearTimeout(acc.authTimer);
      acc.authTimer = null;
    }
    if (acc.handshakeResendTimer) {
      clearInterval(acc.handshakeResendTimer);
      acc.handshakeResendTimer = null;
    }
    acc.lastHelloEnv = null;
    acc.lastProofEnv = null;
    if (acc.reconnectTimer) {
      clearTimeout(acc.reconnectTimer);
      acc.reconnectTimer = null;
    }
    if (acc.heartbeatTimer) {
      clearInterval(acc.heartbeatTimer);
      acc.heartbeatTimer = null;
    }
    if (acc.pingTimeoutTimer) {
      clearTimeout(acc.pingTimeoutTimer);
      acc.pingTimeoutTimer = null;
    }
    if (acc.watchdogTimer) {
      clearInterval(acc.watchdogTimer);
      acc.watchdogTimer = null;
    }
    if (acc.joinDelayTimer) {
      clearTimeout(acc.joinDelayTimer);
      acc.joinDelayTimer = null;
    }
    if (acc.leaveDelayTimer) {
      clearTimeout(acc.leaveDelayTimer);
      acc.leaveDelayTimer = null;
    }
    acc.joinGeneration += 1;
    if (acc.pendingJoin) {
      clearTimeout(acc.pendingJoin.timeoutTimer);
      acc.pendingJoin.resolve(false);
      acc.pendingJoin = null;
    }
    this.clearPendingKickRetry(acc);
    acc.cachedRoutingToken = null;
  }

  private clearPendingKickRetry(acc: InternalAccount): void {
    if (acc.pendingKickRetryTimer) {
      clearTimeout(acc.pendingKickRetryTimer);
      acc.pendingKickRetryTimer = null;
    }
    acc.pendingKickSeq = null;
    acc.pendingKickRunId = null;
  }

  private isSenderNotInRoomMessage(msg: string): boolean {
    const clean = msg.trim();
    if (!clean) return false;
    if (
      /KICK_TARGET_NOT_IN_ROOM|TARGET_NOT_IN_ROOM|TARGET_NOT_FOUND|MEMBER_NOT_IN_ROOM/i.test(clean) ||
      /\btarget\b.{0,24}\b(?:not\s+in|tidak\s+berada)/i.test(clean)
    ) {
      return false;
    }
    if (
      /\b(you are not in|you'?re not in|sender not in|must join|join (?:the |this )?room first|not joined|kamu tidak berada|anda tidak berada|harus masuk room)\b/i.test(
        clean
      )
    ) {
      return true;
    }
    return /^(?:error[:\s_-]*)?(?:NOT_IN_ROOM|NOT_IN_CHANNEL|not in (?:this |the )?(?:room|channel))$/i.test(
      clean
    );
  }

  private closeUdpSocketOnly(acc: InternalAccount): void {
    this.clearUdpTimers(acc);
    if (acc.udpSocket) {
      try {
        acc.udpSocket.removeAllListeners();
        acc.udpSocket.close();
      } catch {
        // ignore
      }
      acc.udpSocket = null;
    }
    acc.udpConnected = false;
    acc.udpConnectedTarget = null;
    acc.udpConnectedHost = null;
    acc.udpConnectedPort = null;
    acc.udpConnecting = false;
    acc.udpSessionId = null;
    acc.sessionKey = null;
    acc.sessionKeyObject = null;
    acc.joinedRooms.clear();
    acc.activeRoom = null;
  }

  private handleSenderNotInRoomDesync(acc: InternalAccount, roomIdRaw: string): void {
    if (acc === this.guardAccount || acc.phase !== 'ready' || this.destroyed) return;
    const targetRoom = roomIdRaw.trim();
    if (!targetRoom || targetRoom.toLowerCase() === 'unknown' || targetRoom.toLowerCase() === 'system') {
      return;
    }
    const desiredMatch = Array.from(acc.desiredRooms).find((r) => this.roomsLooselyMatch(r, targetRoom));
    if (!desiredMatch) return;
    for (const r of Array.from(acc.joinedRooms)) {
      if (this.roomsLooselyMatch(r, targetRoom)) {
        acc.joinedRooms.delete(r);
      }
    }
    if (acc.activeRoom && this.roomsLooselyMatch(acc.activeRoom, targetRoom)) {
      acc.activeRoom = Array.from(acc.joinedRooms)[0] ?? null;
      this.invalidateRoutingToken(acc);
    }
    const nowMs = Date.now();
    if (acc.pendingJoin || (acc.lastAutoRejoinAtMs && nowMs - acc.lastAutoRejoinAtMs < 3_000)) {
      return;
    }
    acc.lastAutoRejoinAtMs = nowMs;
    this.enqueueJoinRoom(acc, desiredMatch);
  }

  public reconnectAccountUdp(accountId: string): void {
    const acc = this.accounts.get(accountId);
    if (!acc) throw new Error('Akun tidak ditemukan.');
    if (!acc.token) throw new Error('Akun belum login lewat REST.');
    acc.manualDisconnect = false;
    this.startUdpHandshake(acc, 0);
  }

  /**
   * MigPy v4 UDP 3-Way Handshake (migpy_demo_5200e7fa.py):
   * 1. OP_HELLO (1, body field 10)
   * 2. OP_CHALLENGE (129 / 0x81, body field 12 -> field 1 cookie)
   * 3. OP_HELLO_PROOF (2, body field 11)
   * 4. OP_HELLO_OK (130 / 0x82, env field 4 session_id, body field 13 -> field 2 session_key, field 5 user_id)
   */
  private startUdpHandshake(acc: InternalAccount, retryAttempt: number, suppressEmit = false): void {
    if (!acc.token) {
      acc.phase = 'error';
      acc.lastError = 'Access token REST tidak tersedia.';
      if (suppressEmit) {
        this.scheduleFastEmit(25);
      } else {
        this.emitNow();
      }
      return;
    }

    this.closeUdpSocketOnly(acc);
    acc.authRetryCount = retryAttempt;
    acc.phase = 'udp_hello';
    acc.sequence = 1;
    acc.clientNonce = crypto.randomBytes(16);
    acc.lastError = null;
    acc.lastErrorCode = null;
    acc.pingWindow = [];
    acc.packetLossPct = null;
    acc.udpSendErrors = 0;
    if (suppressEmit) {
      this.scheduleFastEmit(25);
    } else {
      this.emitNow();
    }

    const sock = dgram.createSocket('udp4');
    try {
      sock.setSendBufferSize(256 * 1024);
      sock.setRecvBufferSize(256 * 1024);
    } catch {
      // Keep OS default if kernel caps UDP buffers lower
    }
    this.ensureResolvedUdpHost();
    acc.udpSocket = sock;

    sock.on('error', (err) => {
      if (acc.udpSocket !== sock) return;
      acc.lastError = `UDP socket error: ${err.message}`;
      acc.lastErrorCode = 'UDP_SOCKET_ERROR';
      this.addLog({
        direction: 'system',
        accountId: acc.id,
        username: acc.username,
        channel: 'UDP',
        frameType: 'udp.error',
        payload: { message: err.message },
      });
      this.handleAuthOrConnectionFailure(acc, `UDP error: ${err.message}`);
    });

    sock.on('message', (msg) => {
      if (acc.udpSocket !== sock) return;
      this.handleUdpDatagram(acc, msg);
    });

    acc.authTimer = setTimeout(() => {
      if (acc.udpSocket !== sock || acc.phase === 'ready') return;
      const reason = `Timeout autentikasi UDP (${Math.round(this.config.authTimeoutMs / 1000)}s) ke ${this.config.udpHost}:${this.config.udpPort} pada tahap ${acc.phase}.`;
      this.addLog({
        direction: 'system',
        accountId: acc.id,
        username: acc.username,
        channel: 'UDP',
        frameType: 'auth.timeout',
        payload: { attempt: retryAttempt + 1, maxRetries: this.config.authMaxRetries, reason },
      });
      this.handleAuthOrConnectionFailure(acc, reason);
    }, this.config.authTimeoutMs);

    const helloBody = encodeHelloBody(acc.token, acc.clientNonce);
    const helloEnv = encodeEnvelopeV4({
      version: 4,
      opcode: MIGPY_OPCODES.HELLO,
      flags: 0,
      sessionId: 0n,
      sequence: 0,
      ack: 0,
      timestamp: Math.floor(Date.now() / 1000),
      authTag: Buffer.alloc(0),
      bodyFieldNumber: 10,
      bodyBytes: helloBody,
    });

    this.sendDatagram(acc, helloEnv, MIGPY_OPCODES.HELLO, 'OP_HELLO (v4)', {
      host: this.config.udpHost,
      port: this.config.udpPort,
      username: acc.username,
      token: '[REDACTED]',
    });

    acc.lastHelloEnv = helloEnv;
    acc.lastProofEnv = null;
    let resendCount = 0;
    acc.handshakeResendTimer = setInterval(() => {
      if (
        this.destroyed ||
        acc.manualDisconnect ||
        acc.udpSocket !== sock ||
        acc.phase === 'ready' ||
        resendCount >= 6
      ) {
        if (acc.handshakeResendTimer) {
          clearInterval(acc.handshakeResendTimer);
          acc.handshakeResendTimer = null;
        }
        return;
      }
      resendCount += 1;
      try {
        if (acc.phase === 'udp_challenge' && acc.lastProofEnv) {
          this.sendDatagram(acc, acc.lastProofEnv, MIGPY_OPCODES.HELLO_PROOF, 'OP_HELLO_PROOF (retry)', {
            attempt: resendCount,
            token: '[REDACTED]',
          });
        } else if (acc.phase === 'udp_hello' && acc.lastHelloEnv) {
          this.sendDatagram(acc, acc.lastHelloEnv, MIGPY_OPCODES.HELLO, 'OP_HELLO (retry)', {
            attempt: resendCount,
            token: '[REDACTED]',
          });
        }
      } catch {
        // ignore transient resend error; authTimer handles ultimate failure
      }
    }, 1500);
  }

  private handleAuthOrConnectionFailure(acc: InternalAccount, reason: string): void {
    this.closeUdpSocketOnly(acc);
    if (this.destroyed || acc.manualDisconnect) {
      acc.phase = 'disconnected';
      this.emitNow();
      return;
    }
    const nextRetry = acc.authRetryCount + 1;
    if (nextRetry < this.config.authMaxRetries) {
      const backoffMs = 1000 * Math.pow(2, acc.authRetryCount);
      acc.phase = 'reconnecting';
      acc.lastError = `${reason} Mencoba ulang (${nextRetry}/${this.config.authMaxRetries})...`;
      this.emitNow();
      acc.reconnectTimer = setTimeout(() => {
        acc.reconnectTimer = null;
        if (!this.destroyed && !acc.manualDisconnect && acc.token) {
          this.startUdpHandshake(acc, nextRetry);
        }
      }, backoffMs);
      return;
    }
    acc.phase = 'error';
    acc.lastError = reason;
    acc.lastErrorCode = 'UDP_AUTH_FAILED';
    this.emitNow();
  }

  private ensureResolvedUdpHost(): void {
    const host = this.config.udpHost.trim();
    if (!host) return;
    if (net.isIP(host) === 4) {
      this.resolvedUdpHost = { host, ip: host, expiresAtMs: Number.MAX_SAFE_INTEGER };
      return;
    }
    const now = Date.now();
    if (
      this.udpHostResolveInFlight ||
      (this.resolvedUdpHost && this.resolvedUdpHost.host === host && now < this.resolvedUdpHost.expiresAtMs)
    ) {
      return;
    }
    this.udpHostResolveInFlight = true;
    dns.lookup(host, { family: 4 }, (err, address) => {
      this.udpHostResolveInFlight = false;
      if (!err && address && net.isIP(address) === 4 && this.config.udpHost.trim() === host) {
        this.resolvedUdpHost = { host, ip: address, expiresAtMs: Date.now() + 60_000 };
      }
    });
  }

  private getFastUdpHost(): string {
    const host = this.config.udpHost.trim();
    const cached = this.resolvedUdpHost;
    if (cached && cached.host === host) {
      if (Date.now() >= cached.expiresAtMs) {
        this.ensureResolvedUdpHost();
      }
      return cached.ip;
    }
    this.ensureResolvedUdpHost();
    return host;
  }

  private sendDatagram(
    acc: InternalAccount,
    packet: Buffer,
    opcode: number,
    frameType: string,
    logPayload?: unknown,
    opts?: { skipLog?: boolean; onSendError?: (err: Error) => void }
  ): void {
    const sock = acc.udpSocket;
    if (!sock) throw new Error('Socket UDP belum aktif.');
    const targetHost = this.getFastUdpHost();
    const targetPort = this.config.udpPort;
    const isHotSilent = Boolean(opts?.skipLog && !opts?.onSendError);
    let handleSendErr: (err?: Error | null) => void;
    if (isHotSilent) {
      if (!acc.defaultSendErrHandler) {
        acc.defaultSendErrHandler = (err?: Error | null) => {
          if (!err) return;
          acc.udpSendErrors = (acc.udpSendErrors ?? 0) + 1;
          this.scheduleEmit();
        };
      }
      handleSendErr = acc.defaultSendErrHandler;
    } else {
      handleSendErr = (err?: Error | null) => {
        if (!err) return;
        acc.udpSendErrors = (acc.udpSendErrors ?? 0) + 1;
        if (opts?.onSendError) {
          acc.lastError = `Gagal kirim datagram ${frameType}: ${err.message}`;
          opts.onSendError(err);
        } else if (!opts?.skipLog) {
          acc.lastError = `Gagal kirim datagram ${frameType}: ${err.message}`;
        }
        this.scheduleEmit();
      };
    }
    if (
      acc.udpConnected &&
      acc.udpConnectedHost === targetHost &&
      acc.udpConnectedPort === targetPort
    ) {
      sock.send(packet, handleSendErr);
    } else {
      if (
        acc.udpConnected &&
        (acc.udpConnectedHost !== targetHost || acc.udpConnectedPort !== targetPort)
      ) {
        try {
          sock.disconnect();
        } catch {
          // ignore disconnect mismatch
        }
        acc.udpConnected = false;
        acc.udpConnectedTarget = null;
        acc.udpConnectedHost = null;
        acc.udpConnectedPort = null;
      }
      sock.send(packet, targetPort, targetHost, handleSendErr);
      if (!acc.udpConnecting && !acc.udpConnected && net.isIP(targetHost) === 4) {
        acc.udpConnecting = true;
        const targetKey = `${targetHost}:${targetPort}`;
        try {
          sock.connect(targetPort, targetHost, () => {
            if (acc.udpSocket !== sock) return;
            acc.udpConnecting = false;
            acc.udpConnected = true;
            acc.udpConnectedTarget = targetKey;
            acc.udpConnectedHost = targetHost;
            acc.udpConnectedPort = targetPort;
          });
        } catch {
          acc.udpConnecting = false;
        }
      }
    }
    if (!opts?.skipLog && opcode !== MIGPY_OPCODES.OP_HEARTBEAT) {
      this.addLog({
        direction: 'send',
        accountId: acc.id,
        username: acc.username,
        channel:
          opcode === MIGPY_OPCODES.OP_SLASH_COMMAND
            ? 'SLASH_CMD'
            : opcode === MIGPY_OPCODES.OP_ROOM_MESSAGE || opcode === MIGPY_OPCODES.OP_APP_FRAME
              ? 'APP_FRAME'
              : 'UDP',
        opcode,
        frameType,
        payload: logPayload ?? { bytes: packet.length },
      });
    }
  }

  private isSessionOrTokenErrorMessage(msg: string): boolean {
    const clean = msg.trim();
    if (!clean) return false;
    return /INVALID_TOKEN|TOKEN_EXPIRED|EXPIRED_TOKEN|SESSION_EXPIRED|INVALID_SESSION|SESSION_INVALID|INVALID_ROUTING|ROUTING_TOKEN|BAD_ROUTING|BAD_SIGNATURE|INVALID_SIGNATURE|AUTH_TAG|AUTH_REQUIRED|UNAUTHENTICATED|UNAUTHORIZED|STALE_TOKEN|TOKEN_INVALID|SESSION_NOT_FOUND|REAUTH/i.test(
      clean
    );
  }

  private invalidateRoutingToken(acc: InternalAccount): void {
    acc.cachedRoutingToken = null;
  }

  private mergeRestSessionState(
    acc: InternalAccount,
    headers: Headers,
    dataObj?: Record<string, unknown>
  ): void {
    acc.loginCookies = mergeSetCookies(acc.loginCookies, headers);
    const newSessionHeaders = extractSessionLoginHeaders(headers, dataObj);
    if (Object.keys(newSessionHeaders).length > 0) {
      acc.loginHeaders = mergeHeadersCaseInsensitive(acc.loginHeaders, newSessionHeaders);
    }
  }

  private hasAccountsInDifferentRoom(accounts: InternalAccount[], targetRoomId: string): boolean {
    const clean = targetRoomId.trim();
    if (!clean) return false;
    for (const acc of accounts) {
      if (acc.activeRoom && !this.roomsLooselyMatch(acc.activeRoom, clean)) {
        return true;
      }
      for (const r of acc.joinedRooms) {
        if (!this.roomsLooselyMatch(r, clean)) return true;
      }
      for (const r of acc.desiredRooms) {
        if (!this.roomsLooselyMatch(r, clean)) return true;
      }
    }
    return false;
  }

  private clearNonMatchingRooms(acc: InternalAccount, targetRoomId: string): void {
    const targetClean = targetRoomId.trim();
    if (!targetClean) return;
    for (const r of Array.from(acc.joinedRooms)) {
      if (!this.roomsLooselyMatch(r, targetClean)) {
        acc.joinedRooms.delete(r);
      }
    }
    for (const r of Array.from(acc.desiredRooms)) {
      if (!this.roomsLooselyMatch(r, targetClean)) {
        acc.desiredRooms.delete(r);
      }
    }
    acc.joinQueue = acc.joinQueue.filter((r) => this.roomsLooselyMatch(r, targetClean));
    if (acc.activeRoom && !this.roomsLooselyMatch(acc.activeRoom, targetClean)) {
      acc.activeRoom = null;
    }
    if (acc.lastKickRoomId && !this.roomsLooselyMatch(acc.lastKickRoomId, targetClean)) {
      acc.lastKickRoomId = undefined;
      acc.lastKickTarget = undefined;
      acc.lastKickTargetAtMs = undefined;
    }
    this.clearPendingKickRetry(acc);
    this.invalidateRoutingToken(acc);
  }

  private collectOldNonMatchingRooms(acc: InternalAccount, targetRoomId: string): string[] {
    const cleanTarget = targetRoomId.trim();
    const out = new Map<string, string>();
    const pushIfOld = (raw?: string | null) => {
      const clean = raw?.trim();
      if (!clean) return;
      if (cleanTarget && this.roomsLooselyMatch(clean, cleanTarget)) return;
      const lower = clean.toLowerCase();
      if (!out.has(lower)) out.set(lower, clean);
    };
    for (const r of acc.joinedRooms) pushIfOld(r);
    pushIfOld(acc.activeRoom);
    pushIfOld(acc.pendingJoin?.roomId);
    for (const r of acc.desiredRooms) pushIfOld(r);
    for (const r of acc.joinQueue) pushIfOld(r);
    return Array.from(out.values());
  }

  private leaveOldRoomsForSwitch(
    acc: InternalAccount,
    targetRoomId: string,
    cooldownUntilMs: number
  ): boolean {
    const oldRooms = this.collectOldNonMatchingRooms(acc, targetRoomId);
    if (oldRooms.length === 0) return false;
    for (const oldRoom of oldRooms) {
      acc.leftCooldownUntilByRoom.set(oldRoom.toLowerCase(), cooldownUntilMs);
    }
    let sentAnyLeave = false;
    if (
      acc.phase === 'ready' &&
      acc.udpSocket &&
      acc.udpSessionId &&
      acc.sessionKey &&
      acc.sessionKey.length > 0
    ) {
      for (const oldRoom of oldRooms) {
        try {
          const leaveBody = encodeRoomRefBody(oldRoom);
          this.sendAuthenticatedFrame({
            acc,
            opcode: MIGPY_OPCODES.OP_LEAVE,
            bodyFieldNumber: 21,
            bodyBytes: leaveBody,
            reliable: true,
            roomId: oldRoom,
            frameType: 'OP_LEAVE',
            logPayload: { roomId: oldRoom, reason: 'switch_room' },
            forceRefreshRoutingToken: true,
          });
          sentAnyLeave = true;
        } catch {
          // ignore individual old-room leave error
        }
      }
    }
    return sentAnyLeave;
  }

  private ensureAccountSessionFresh(
    acc: InternalAccount,
    opts?: { force?: boolean; reconnectUdpOnRefresh?: boolean; reconnectRoomId?: string }
  ): Promise<boolean> {
    if (this.destroyed || acc.manualDisconnect) return Promise.resolve(false);
    if (acc.refreshInFlight) return acc.refreshInFlight;

    const nowMs = Date.now();
    const isNearExpiry =
      acc.tokenExpiresAtMs !== null && nowMs >= acc.tokenExpiresAtMs - 30_000;
    const needsRefresh = Boolean(opts?.force) || isNearExpiry;
    if (!needsRefresh) return Promise.resolve(true);

    if (
      !opts?.force &&
      acc.lastAutoSessionRefreshAtMs &&
      nowMs - acc.lastAutoSessionRefreshAtMs < 4_000
    ) {
      return Promise.resolve(false);
    }
    if (
      opts?.force &&
      opts?.reconnectUdpOnRefresh &&
      acc.lastAutoSessionRefreshAtMs &&
      nowMs - acc.lastAutoSessionRefreshAtMs < 3_000
    ) {
      return Promise.resolve(false);
    }

    acc.lastAutoSessionRefreshAtMs = nowMs;
    const task = (async () => {
      let refreshed = false;
      if (acc.refreshToken) {
        try {
          await this.refreshAccountToken(acc.id);
          refreshed = true;
        } catch {
          refreshed = false;
        }
      }
      if (!refreshed && opts?.force && acc.username && acc.password) {
        try {
          const loginRes = await this.restLoginCall(acc.username, acc.password, acc.invisible);
          acc.username = loginRes.confirmedUser;
          acc.userId = loginRes.confirmedUser;
          acc.token = loginRes.token;
          acc.tokenType = loginRes.tokenType;
          acc.refreshToken = loginRes.refreshToken;
          acc.tokenExpiresAtMs = Date.now() + loginRes.expiresIn * 1000;
          acc.loginCookies = loginRes.cookies;
          acc.loginHeaders = loginRes.headers;
          this.invalidateRoutingToken(acc);
          this.scheduleTokenRefresh(acc, loginRes.expiresIn);
          refreshed = true;
        } catch {
          refreshed = false;
        }
      }
      if (refreshed) {
        this.invalidateRoutingToken(acc);
        if (opts?.reconnectUdpOnRefresh && !this.destroyed && !acc.manualDisconnect && acc.token) {
          const desiredRoom = (opts.reconnectRoomId || acc.activeRoom || '').trim();
          if (desiredRoom && desiredRoom.toLowerCase() !== 'unknown' && desiredRoom.toLowerCase() !== 'system') {
            acc.desiredRooms.add(desiredRoom);
          }
          this.startUdpHandshake(acc, 0, true);
        }
      }
      return refreshed;
    })().finally(() => {
      acc.refreshInFlight = null;
    });

    acc.refreshInFlight = task;
    return task;
  }

  private getOrCreateRoutingToken(
    acc: InternalAccount,
    roomId: string,
    forceRefresh = false,
    nowMsParam?: number
  ): Buffer {
    if (!acc.udpSessionId || !acc.sessionKey || acc.sessionKey.length === 0) {
      return Buffer.alloc(0);
    }
    const userId = acc.userId || acc.username;
    const nowMs = nowMsParam ?? Date.now();
    const cached = acc.cachedRoutingToken;
    if (
      !forceRefresh &&
      cached &&
      cached.sessionId === acc.udpSessionId &&
      cached.sessionKey === acc.sessionKey &&
      cached.userId === userId &&
      cached.roomId === roomId &&
      nowMs < cached.refreshAfterMs
    ) {
      return cached.token;
    }
    const token = encodeRoutingToken({
      sessionId: acc.udpSessionId,
      userId,
      roomId,
      sessionKey: acc.sessionKey,
      sessionKeyObject: acc.sessionKeyObject,
    });
    if (token.length > 0) {
      acc.cachedRoutingToken = {
        sessionId: acc.udpSessionId,
        sessionKey: acc.sessionKey,
        userId,
        roomId,
        token,
        refreshAfterMs: nowMs + 30_000,
      };
    } else {
      acc.cachedRoutingToken = null;
    }
    return token;
  }

  private sendAuthenticatedFrame(params: {
    acc: InternalAccount;
    opcode: number;
    bodyFieldNumber: number;
    bodyBytes: Buffer;
    reliable: boolean;
    roomId: string;
    frameType: string;
    logPayload?: unknown;
    skipLog?: boolean;
    forceRefreshRoutingToken?: boolean;
    timestampSec?: number;
    nowMs?: number;
    onSendError?: (err: Error) => void;
  }): { packet: Buffer; seq: number } {
    const { acc } = params;
    if (!acc.udpSocket || !acc.udpSessionId || !acc.sessionKey || acc.sessionKey.length === 0) {
      throw new Error(`Sesi UDP akun ${acc.username} belum terautentikasi.`);
    }
    const seq = acc.sequence++;
    const routingToken = this.getOrCreateRoutingToken(
      acc,
      params.roomId,
      Boolean(params.forceRefreshRoutingToken),
      params.nowMs
    );
    const packet = buildAuthenticatedEnvelopeV4({
      sessionKey: acc.sessionKey,
      sessionKeyObject: acc.sessionKeyObject,
      opcode: params.opcode,
      reliable: params.reliable,
      sessionId: acc.udpSessionId,
      sequence: seq,
      ack: 0,
      userId: acc.userId || acc.username,
      roomId: params.roomId,
      bodyFieldNumber: params.bodyFieldNumber,
      bodyBytes: params.bodyBytes,
      routingToken,
      timestampSec: params.timestampSec,
    });
    this.sendDatagram(acc, packet, params.opcode, params.frameType, params.logPayload, {
      skipLog: params.skipLog,
      onSendError: params.onSendError,
    });
    return { packet, seq };
  }

  private handleUdpDatagram(acc: InternalAccount, raw: Buffer): void {
    const detectedPerfMs = getPerfNow();
    acc.lastIncomingAtMs = Date.now();
    let env: Record<number, bigint | Buffer>;
    try {
      env = parseProtobufMap(raw);
    } catch {
      return;
    }

    const opcodeVal = env[2];
    const opcode = typeof opcodeVal === 'bigint' ? Number(opcodeVal) : 0;
    const opName = OPCODE_NAMES[opcode] || formatOpcodeHex(opcode);
    acc.lastRecvLabel = opName;
    acc.lastRecvAtMs = Date.now();

    // 1. OP_CHALLENGE (129 / 0x81)
    if (opcode === MIGPY_OPCODES.CHALLENGE) {
      acc.phase = 'udp_challenge';
      const challengeBuf = env[12] instanceof Buffer ? env[12] : Buffer.alloc(0);
      const challengeMap = parseProtobufMap(challengeBuf);
      const cookie = challengeMap[1] instanceof Buffer ? challengeMap[1] : Buffer.alloc(16);

      this.addLog({
        direction: 'recv',
        accountId: acc.id,
        username: acc.username,
        channel: 'UDP',
        opcode,
        frameType: 'OP_CHALLENGE',
        payload: { cookieBytes: cookie.length },
      });

      const proofBody = encodeHelloProofBody(cookie, acc.clientNonce, acc.token || '');
      const proofEnv = encodeEnvelopeV4({
        version: 4,
        opcode: MIGPY_OPCODES.HELLO_PROOF,
        flags: 0,
        sessionId: 0n,
        sequence: 0,
        ack: 0,
        timestamp: Math.floor(Date.now() / 1000),
        authTag: Buffer.alloc(0),
        bodyFieldNumber: 11,
        bodyBytes: proofBody,
      });
      this.sendDatagram(acc, proofEnv, MIGPY_OPCODES.HELLO_PROOF, 'OP_HELLO_PROOF (v4)', {
        cookieBytes: cookie.length,
        token: '[REDACTED]',
      });
      acc.lastProofEnv = proofEnv;
      this.emitNow();
      return;
    }

    // 2. OP_HELLO_OK (130 / 0x82) -> Session is CONNECTED & READY!
    if (opcode === MIGPY_OPCODES.HELLO_OK) {
      if (acc.authTimer) {
        clearTimeout(acc.authTimer);
        acc.authTimer = null;
      }
      if (acc.handshakeResendTimer) {
        clearInterval(acc.handshakeResendTimer);
        acc.handshakeResendTimer = null;
      }
      acc.lastHelloEnv = null;
      acc.lastProofEnv = null;
      const sessionIdVal = typeof env[4] === 'bigint' ? env[4] : 0n;
      const okBuf = env[13] instanceof Buffer ? env[13] : Buffer.alloc(0);
      const okFields = parseProtobufMap(okBuf);
      const sessionKey = okFields[2] instanceof Buffer ? Buffer.from(okFields[2]) : Buffer.alloc(0);
      const userId =
        okFields[5] instanceof Buffer
          ? okFields[5].toString('utf8').replace(/\0/g, '').trim()
          : acc.username;

      if (sessionIdVal === 0n || sessionKey.length === 0) {
        this.handleAuthOrConnectionFailure(
          acc,
          'OP_HELLO_OK tidak membawa session_id / session_key valid.'
        );
        return;
      }

      acc.udpSessionId = sessionIdVal;
      acc.sessionKey = sessionKey;
      acc.sessionKeyObject = crypto.createSecretKey(sessionKey);
      acc.userId = userId || acc.username;
      acc.cachedRoutingToken = null;
      acc.phase = 'ready';
      acc.authRetryCount = 0;
      acc.reconnectAttempt = 0;
      acc.connectedAt = nowIso();
      acc.lastError = null;
      acc.lastErrorCode = null;

      this.addLog({
        direction: 'recv',
        accountId: acc.id,
        username: acc.username,
        channel: 'UDP',
        opcode,
        frameType: 'OP_HELLO_OK (CONNECTED)',
        payload: {
          sessionId: sessionIdVal.toString(),
          userId: acc.userId,
          sessionKeyBytes: sessionKey.length,
        },
      });

      this.startKeepAliveAndWatchdog(acc);
      this.emitNow();

      // Send immediate initial PING + rejoin desired rooms if reconnecting
      try {
        this.sendPingForAccount(acc);
      } catch {
        // ignore
      }
      if (acc.desiredRooms.size > 0) {
        for (const roomId of acc.desiredRooms) {
          if (!this.findMatchingJoinedRoom(acc, roomId)) {
            this.enqueueJoinRoom(acc, roomId);
          }
        }
        if (this.guardAccount === acc && !this.guardWatcherRunning) {
          this.startGuardRoomWatcher(Array.from(acc.desiredRooms)[0]);
        }
      }
      const nowMs = Date.now();
      for (const [leftRoomLower, until] of Array.from(acc.leftCooldownUntilByRoom.entries())) {
        if (until <= nowMs) {
          acc.leftCooldownUntilByRoom.delete(leftRoomLower);
          continue;
        }
        const isDesired = Array.from(acc.desiredRooms).some(
          (r) => r.toLowerCase() === leftRoomLower
        );
        if (!isDesired) {
          try {
            const leaveBody = encodeRoomRefBody(leftRoomLower);
            this.sendAuthenticatedFrame({
              acc,
              opcode: MIGPY_OPCODES.OP_LEAVE,
              bodyFieldNumber: 21,
              bodyBytes: leaveBody,
              reliable: true,
              roomId: leftRoomLower,
              frameType: 'OP_LEAVE',
              logPayload: { roomId: leftRoomLower, reason: 'reconnect_after_leave' },
            });
          } catch {
            // ignore
          }
        }
      }
      return;
    }

    // 3. OP_PONG (131 / 0x83)
    if (opcode === MIGPY_OPCODES.OP_PONG) {
      const recvPerfMs = getPerfNow();
      const recvWallMs = Date.now();
      acc.lastPongAt = nowIso();
      let measuredRttMs: number | null = null;
      const sentWallMs = acc.lastPingSentWallMs ?? null;
      if (acc.pingTimeoutTimer) {
        clearTimeout(acc.pingTimeoutTimer);
        acc.pingTimeoutTimer = null;
      }
      if (acc.lastPingSentPerfMs !== null) {
        measuredRttMs = Math.max(1, Math.round(recvPerfMs - acc.lastPingSentPerfMs));
        this.recordRttSample(acc, measuredRttMs);
        const win = acc.pingWindow ?? (acc.pingWindow = []);
        win.push(true);
        if (win.length > 20) win.shift();
        const lost = win.reduce((n, ok) => n + (ok ? 0 : 1), 0);
        acc.packetLossPct = Math.round((lost / win.length) * 100);
        acc.lastPingSentPerfMs = null;
        acc.lastPingSentWallMs = null;
      }
      const pongBody = this.extractEnvelopeBodyBuffer(env, [14, 15, 20, 22, 25]);
      const pongJson = pongBody.length > 0 ? decodeAppEventJson(pongBody) : null;
      const pongSub = pongBody.length > 0 ? parseProtobufMap(pongBody) : {};
      const pongServerTsMs = this.extractPacketTimestampMs(env, pongJson, [pongSub]);
      if (pongServerTsMs !== null && sentWallMs !== null && measuredRttMs !== null) {
        this.recordClockSkewSample(acc, pongServerTsMs, sentWallMs, recvWallMs, measuredRttMs, 'pong');
      }
      this.addLog({
        direction: 'recv',
        accountId: acc.id,
        username: acc.username,
        channel: 'UDP',
        opcode,
        frameType: 'OP_PONG',
        payload: {
          latencyMs: acc.latencyMs,
          rttMinMs: acc.rttMinMs ?? null,
          rttAvgMs: acc.rttAvgMs ?? null,
          jitterMs: acc.jitterMs ?? null,
          clockSkewMs: acc.clockSkewMs ?? null,
        },
      });
      this.scheduleEmit();
      // Gently warm up RTT/jitter/skew samples automatically after connect (no manual ping needed)
      if ((acc.rttSamplesMs?.length ?? 0) < 3) {
        const warmupTimer = setTimeout(() => {
          if (
            this.destroyed ||
            acc.phase !== 'ready' ||
            !acc.udpSocket ||
            this.accounts.get(acc.id) !== acc
          ) {
            return;
          }
          if ((acc.rttSamplesMs?.length ?? 0) < 3) {
            this.maybeAutoPingForSync(acc, 1_000);
          }
        }, 1_200);
        if (typeof warmupTimer.unref === 'function') warmupTimer.unref();
      }
      return;
    }

    // 4. OP_ERROR (132 / 0x84)
    if (opcode === MIGPY_OPCODES.OP_ERROR) {
      const errBuf = env[15] instanceof Buffer ? env[15] : env[20] instanceof Buffer ? env[20] : env[12] instanceof Buffer ? env[12] : Buffer.alloc(0);
      const errMap = parseProtobufMap(errBuf);
      const msg =
        errMap[2] instanceof Buffer
          ? errMap[2].toString('utf8')
          : errMap[1] instanceof Buffer
            ? errMap[1].toString('utf8')
            : 'Gateway menolak perintah / handshake.';
      this.addLog({
        direction: 'recv',
        accountId: acc.id,
        username: acc.username,
        channel: 'UDP',
        opcode,
        frameType: 'OP_ERROR',
        payload: { message: msg },
      });
      if (acc.phase !== 'ready') {
        if (this.isSessionOrTokenErrorMessage(msg) && (acc.refreshToken || acc.password)) {
          void this.ensureAccountSessionFresh(acc, {
            force: true,
            reconnectUdpOnRefresh: true,
            reconnectRoomId: acc.activeRoom || this.voteKickConfig.roomId,
          }).then((ok) => {
            if (!ok && acc.phase !== 'ready' && !this.destroyed && !acc.manualDisconnect) {
              this.handleAuthOrConnectionFailure(acc, `Gateway error (132): ${msg}`);
            }
          });
          return;
        }
        this.handleAuthOrConnectionFailure(acc, `Gateway error (132): ${msg}`);
      } else {
        const hadPendingKick = acc.pendingKickSeq !== null && acc.pendingKickRunId === this.voteKickRunId;
        this.clearPendingKickRetry(acc);
        const isNotInRoom = /KICK_TARGET_NOT_IN_ROOM|TARGET_NOT_IN_ROOM|USER_NOT_IN_ROOM|NOT_IN_ROOM|NOT_IN_CHANNEL|not in room/i.test(
          msg
        );
        const isSenderNotInRoom = this.isSenderNotInRoomMessage(msg);
        const isSessionErr = this.isSessionOrTokenErrorMessage(msg);
        const targetRoom = acc.activeRoom || this.voteKickConfig.roomId;
        if (isSessionErr || isNotInRoom || isSenderNotInRoom) {
          this.invalidateRoutingToken(acc);
        }
        if (isSessionErr) {
          void this.ensureAccountSessionFresh(acc, {
            force: true,
            reconnectUdpOnRefresh: true,
            reconnectRoomId: targetRoom,
          });
        }
        if (acc !== this.guardAccount) {
          if (isSenderNotInRoom) {
            this.handleSenderNotInRoomDesync(acc, targetRoom);
          }
          const errStrings = this.extractStringsFromProtobuf(errBuf);
          const errCombined = this.cleanNoticeText([msg, ...errStrings].filter(Boolean).join(' '));
          const absentTarget = isSenderNotInRoom
            ? null
            : this.extractAbsentTargetFromError(errCombined, targetRoom, acc);
          if (absentTarget) {
            const explicitNamed = Boolean(this.extractKnownTargetFromText(errCombined, targetRoom));
            this.recordTargetAbsentInRoom(acc, absentTarget, targetRoom, { explicitNamed });
          }
        }
        const nowErr = Date.now();
        const isExpectedPostLeave =
          isNotInRoom &&
          acc.desiredRooms.size === 0 &&
          Array.from(acc.leftCooldownUntilByRoom.values()).some((until) => until > nowErr);
        const isKickOnlyError =
          /^KICK_/i.test(msg.trim()) ||
          /\b(already_voted|vote_in_progress|kick_target_not_in_room|immune)\b/i.test(msg);
        const isAlreadyInRoom =
          !isKickOnlyError &&
          /\bALREADY_IN_ROOM\b|\balready\s+in\s+(?:this\s+|the\s+)?(?:room|channel)\b|\balready\s+joined\b|\bsudah\s+(?:di\s+dalam|masuk)\s+(?:room|channel)\b/i.test(
            msg
          );
        acc.lastRecvLabel = `OP_ERROR(${msg.trim().slice(0, 28)})`;
        acc.lastRecvAtMs = nowErr;
        if (!isExpectedPostLeave && !isAlreadyInRoom) {
          if (hadPendingKick && this.voteKickRun.running) {
            if (this.voteKickRun.succeeded > 0) this.voteKickRun.succeeded -= 1;
            this.voteKickRun.failed += 1;
          }
          acc.lastError = msg;
          acc.lastErrorAtMs = nowErr;
          this.recordVoteKickServerError(acc, msg);
        }
        if (isAlreadyInRoom && (acc.pendingJoin || acc.desiredRooms.size > 0)) {
          const alreadyRoom =
            acc.pendingJoin?.roomId ||
            Array.from(acc.desiredRooms)[0] ||
            targetRoom;
          if (alreadyRoom && !['unknown', 'system'].includes(alreadyRoom.trim().toLowerCase())) {
            this.recordAccountJoinedRoom(acc, alreadyRoom, {
              aliasRoomId: acc.pendingJoin?.roomId || undefined,
              resolvePendingJoin: true,
              requireNotOnCooldown: true,
            });
            this.emitNow();
            return;
          }
        }
        if (acc.pendingJoin) {
          const isOldRoomLeaveError =
            (isNotInRoom || isSenderNotInRoom) &&
            Array.from(acc.leftCooldownUntilByRoom.entries()).some(
              ([leftKey, until]) =>
                until > nowErr &&
                !this.roomsLooselyMatch(leftKey, acc.pendingJoin!.roomId) &&
                msg.toLowerCase().includes(leftKey)
            );
          if (!isExpectedPostLeave && !isOldRoomLeaveError && !isKickOnlyError) {
            clearTimeout(acc.pendingJoin.timeoutTimer);
            acc.pendingJoin.resolve(false);
            acc.pendingJoin = null;
          }
        }
        if (this.voteKickRun.running) {
          this.scheduleFastEmit(50);
        } else {
          this.emitNow();
        }
      }
      return;
    }

    // 5. OP_ROOM_STATE (137 / 0x89) -> Room Join / Roster Snapshot
    if (opcode === MIGPY_OPCODES.OP_ROOM_STATE) {
      const stateBuf = this.extractEnvelopeBodyBuffer(env, [22, 20, 21, 25]);
      const stateJson = stateBuf.length > 0 ? decodeAppEventJson(stateBuf) : null;
      const stateMap = stateJson ? {} : parseProtobufMap(stateBuf);
      const readStateRoomStr = (val: unknown): string => {
        if (val instanceof Buffer) return val.toString('utf8').replace(/\0/g, '').trim();
        if (typeof val === 'string' && val.trim()) return val.trim();
        if (typeof val === 'number' && Number.isFinite(val)) return String(val);
        return '';
      };
      const jsonDataObj =
        stateJson?.data && typeof stateJson.data === 'object' && !Array.isArray(stateJson.data)
          ? (stateJson.data as Record<string, unknown>)
          : null;
      const roomIdFromState = stateJson
        ? readStateRoomStr(
            jsonDataObj?.roomId ??
              jsonDataObj?.room_id ??
              jsonDataObj?.room ??
              stateJson.roomId ??
              stateJson.room_id ??
              stateJson.room
          )
        : stateMap[1] instanceof Buffer
          ? stateMap[1].toString('utf8').replace(/\0/g, '').trim()
          : '';
      const roomId = roomIdFromState || acc.pendingJoin?.roomId || acc.activeRoom || 'unknown';
      const members = stateJson ? [] : parseRoomStateMembers(stateBuf);

      const seenMemberLower = new Set<string>();
      const participants: RoomParticipant[] = members
        .filter((m) => {
          const l = m.username.toLowerCase();
          if (!l || seenMemberLower.has(l)) return false;
          seenMemberLower.add(l);
          return true;
        })
        .map((m) => ({
          username: m.username,
          role: m.role,
          badge: m.badge || undefined,
        }));
      if (!this.voteKickRun.running) {
        participants.sort((a, b) => compareUsernames(a.username, b.username));
      }

      const roomLowerState = roomId.trim().toLowerCase();
      const isWantedRoom = Array.from(acc.desiredRooms).some(
        (r) => this.roomsLooselyMatch(r, roomId)
      );
      const nowStateMs = Date.now();
      let leftUntil = acc.leftCooldownUntilByRoom.get(roomLowerState) ?? 0;
      if (leftUntil <= nowStateMs) {
        for (const [leftKey, until] of acc.leftCooldownUntilByRoom.entries()) {
          if (until > nowStateMs && this.roomsLooselyMatch(leftKey, roomId)) {
            leftUntil = until;
            break;
          }
        }
      }
      if (!isWantedRoom && nowStateMs < leftUntil) {
        if (acc.pendingJoin && this.roomsLooselyMatch(acc.pendingJoin.roomId, roomId)) {
          clearTimeout(acc.pendingJoin.timeoutTimer);
          acc.pendingJoin.resolve(false);
          acc.pendingJoin = null;
        }
        try {
          const leaveBody = encodeRoomRefBody(roomId);
          this.sendAuthenticatedFrame({
            acc,
            opcode: MIGPY_OPCODES.OP_LEAVE,
            bodyFieldNumber: 21,
            bodyBytes: leaveBody,
            reliable: true,
            roomId,
            frameType: 'OP_LEAVE',
            logPayload: { roomId, reason: 'stale_room_state_after_leave' },
          });
        } catch {
          // ignore
        }
        return;
      }

      const isPendingJoinMatch = Boolean(
        acc.pendingJoin &&
          (this.roomsLooselyMatch(acc.pendingJoin.roomId, roomId) ||
            (Boolean(roomIdFromState) && acc.joinedRooms.size === 0))
      );

      if (roomIdFromState) {
        this.rememberCanonicalRoomId(roomIdFromState, roomIdFromState);
        if (acc.pendingJoin?.roomId && isPendingJoinMatch) {
          this.rememberCanonicalRoomId(acc.pendingJoin.roomId, roomIdFromState);
        }
        for (const desired of acc.desiredRooms) {
          if (this.roomsLooselyMatch(desired, roomIdFromState)) {
            this.rememberCanonicalRoomId(desired, roomIdFromState);
          }
        }
      }

      const wasAlreadyJoined = Array.from(acc.joinedRooms).some((r) =>
        this.roomsLooselyMatch(r, roomId)
      );
      for (const existingJoined of Array.from(acc.joinedRooms)) {
        if (existingJoined !== roomId && this.roomsLooselyMatch(existingJoined, roomId)) {
          acc.joinedRooms.delete(existingJoined);
        }
      }
      const prevActiveRoom = (acc.activeRoom || '').trim();
      const switchedRoom = !prevActiveRoom || prevActiveRoom !== roomId;
      acc.joinedRooms.add(roomId);
      acc.desiredRooms.add(roomId);
      acc.activeRoom = roomId;
      if (switchedRoom) {
        this.clearPendingKickRetry(acc);
        this.invalidateRoutingToken(acc);
        this.getOrCreateRoutingToken(acc, roomId, true);
      }
      this.maybeAutoPingForSync(acc, 5_000);

      if (this.guardAccount && acc === this.guardAccount) {
        if (participants.length > 0 && this.guardRoomUsers.length === 0) {
          const targetSet = new Set(this.guardTargets.map((t) => t.toLowerCase()));
          this.guardRoomUsers = participants.filter(
            (p) => !targetSet.has(p.username.toLowerCase())
          );
          this.processGuardIdenticalUsernames();
        }
        if (acc.phase === 'ready' && this.guardTargets.length > 0) {
          void this.kickGuardTargets(roomId);
        } else if (wasAlreadyJoined && acc.phase === 'ready') {
          void this.triggerGuardAutoListUser(roomId);
        }
      } else if (
        this.guardAccount &&
        this.guardAccount.phase === 'ready' &&
        participants.length > 0
      ) {
        const guardRoom = (
          this.guardAccount.activeRoom ||
          Array.from(this.guardAccount.joinedRooms)[0] ||
          this.guardRoomId
        ).trim();
        if (guardRoom && this.roomsLooselyMatch(roomId, guardRoom)) {
          const knownSet = new Set<string>([
            this.guardAccount.username.toLowerCase(),
            ...this.guardRoomUsers.map((u) => u.username.toLowerCase()),
            ...this.guardTargets.map((t) => t.toLowerCase()),
            ...this.guardFilters.map((f) => f.toLowerCase()),
          ]);
          const newcomer = participants.find((p) => !knownSet.has(p.username.toLowerCase()));
          if (newcomer) {
            void this.triggerGuardAutoListUser(roomId, newcomer.username);
          }
        }
      }

      if (acc.pendingJoin && isPendingJoinMatch) {
        clearTimeout(acc.pendingJoin.timeoutTimer);
        acc.pendingJoin.resolve(true);
        acc.pendingJoin = null;
      }

      if (!this.voteKickRun.running) {
        this.addRoomEvent({
          roomId,
          action: 'joined',
          username: acc.username,
          text: `Bergabung ke room ${roomId} (${participants.length} pengguna).`,
          receivedBy: acc.username,
        });
        this.addLog({
          direction: 'recv',
          accountId: acc.id,
          username: acc.username,
          channel: 'APP_FRAME',
          opcode,
          frameType: 'OP_ROOM_STATE',
          payload: { roomId, memberCount: participants.length },
        });
      }
      if (this.floodRun.running || this.voteKickRun.running) {
        this.scheduleEmit();
      } else {
        this.scheduleFastEmit(16);
      }
      return;
    }

    // 6. OP_ROOM_EVENT (133 / 0x85) -> Inbound room chat message
    if (opcode === MIGPY_OPCODES.OP_ROOM_EVENT) {
      const roomEvBuf = this.extractEnvelopeBodyBuffer(env, [22, 20, 25]);
      const jsonEv = decodeAppEventJson(roomEvBuf);
      if (jsonEv) {
        this.handleAppJsonEvent(acc, jsonEv, env, detectedPerfMs);
        return;
      }
      const sub = parseProtobufMap(roomEvBuf);
      const roomIdFromEv =
        sub[1] instanceof Buffer
          ? sub[1].toString('utf8').replace(/\0/g, '').trim()
          : '';
      const roomId = roomIdFromEv || acc.activeRoom || acc.pendingJoin?.roomId || 'unknown';
      const wireBuf = sub[2] instanceof Buffer ? sub[2] : Buffer.alloc(0);
      const wireSub = parseProtobufMap(wireBuf);
      const directTxt =
        wireSub[5] instanceof Buffer
          ? wireSub[5].toString('utf8')
          : wireSub[4] instanceof Buffer
            ? wireSub[4].toString('utf8')
            : sub[4] instanceof Buffer
              ? sub[4].toString('utf8')
              : sub[5] instanceof Buffer
                ? sub[5].toString('utf8')
                : '';
      const extractedStrings = this.extractStringsFromProtobuf(roomEvBuf);
      const allEnvStrings =
        directTxt || extractedStrings.length > 0 ? [] : this.extractAllEnvelopeStrings(env, raw);
      const rawTxt = (directTxt || extractedStrings.filter((s) => s !== roomId).join(' ')).trim();
      const txt = this.cleanNoticeText(rawTxt);
      const combinedRoomEvText = directTxt
        ? txt
        : this.cleanNoticeText(
            [rawTxt, ...extractedStrings.filter((s) => s !== roomId), ...allEnvStrings.filter((s) => s !== roomId)]
              .filter(Boolean)
              .join(' ')
          );
      const sender =
        wireSub[6] instanceof Buffer
          ? this.cleanNoticeText(wireSub[6].toString('utf8'))
          : sub[3] instanceof Buffer
            ? this.cleanNoticeText(sub[3].toString('utf8'))
            : 'room';

      const eventNoticeText = combinedRoomEvText || txt;
      const roomIdCleanEv = roomId.trim().toLowerCase();
      if (
        roomIdCleanEv &&
        roomIdCleanEv !== 'unknown' &&
        roomIdCleanEv !== 'system' &&
        !this.isRoomLeftNotice(eventNoticeText, sender) &&
        !this.findMatchingJoinedRoom(acc, roomId) &&
        (Boolean(acc.pendingJoin && (this.roomsLooselyMatch(acc.pendingJoin.roomId, roomId) || acc.joinedRooms.size === 0)) ||
          Array.from(acc.desiredRooms).some((r) => this.roomsLooselyMatch(r, roomId)))
      ) {
        this.recordAccountJoinedRoom(acc, roomId, {
          aliasRoomId: acc.pendingJoin?.roomId || undefined,
          resolvePendingJoin: true,
          requireNotOnCooldown: true,
        });
      }
      if (eventNoticeText) {
        const roomEvSystemText = this.cleanNoticeText(
          [
            txt,
            ...extractedStrings.filter(
              (s) => s !== roomId && (!sender || s.trim().toLowerCase() !== sender.trim().toLowerCase())
            ),
          ]
            .filter(Boolean)
            .join(' ')
        ) || eventNoticeText;
        const roomEvFallbackText = directTxt
          ? this.cleanNoticeText(
              [
                txt,
                sender && !/^(room|system|server)$/i.test(sender) ? sender : '',
                ...this.extractStringsFromProtobuf(roomEvBuf).filter((s) => s !== roomId),
              ]
                .filter(Boolean)
                .join(' ')
            )
          : eventNoticeText;
        const isSystemEventSender =
          !sender ||
          /^(room|system|server|admin|bot|notice|moderator|mod)$/i.test(sender.trim()) ||
          this.roomsLooselyMatch(sender, roomId);
        const hasStrictServerKickPhrase =
          /\b(has\s+(?:already\s+)?been\s+kicked|was(?:\s+already)?\s+kicked|is\s+kicked|has\s+(?:already\s+)?been\s+booted|was(?:\s+already)?\s+booted|telah\s+di[- ]?kick|berhasil\s+di[- ]?kick|sudah\s+di[- ]?kick|telah\s+dikeluarkan|berhasil\s+dikeluarkan|sudah\s+dikeluarkan|terkick)\b/i.test(
            eventNoticeText
          );
        const isSubjectlessKickNotice =
          /^(?:has\s+(?:already\s+)?been|was(?:\s+already)?)\s+(?:kicked|booted)\b/i.test(txt);
        const kickCandidateText = isSystemEventSender
          ? roomEvSystemText
          : isSubjectlessKickNotice && sender
            ? `${sender} ${txt}`.trim()
            : eventNoticeText;
        const isKickNotice =
          this.isRoomKickedNotice(kickCandidateText) &&
          (isSystemEventSender || hasStrictServerKickPhrase);
        if (isKickNotice) {
          const matchedTarget =
            this.extractKickedTargetFromNotice(kickCandidateText, roomId) ||
            (isSystemEventSender ? this.findKickedTargetMatch(sender, roomId) : null) ||
            (isSystemEventSender
              ? this.extractKickedTargetFromNotice(`${sender} ${kickCandidateText}`.trim(), roomId)
              : null);
          if (matchedTarget) {
            this.markTargetKicked(matchedTarget, roomId, { confirmed: true });
          }
          this.releaseVoteTimerIfEnded(roomId, matchedTarget);
        } else if (this.isVoteEndedText(eventNoticeText)) {
          const endedTarget = this.extractVoteEndedTarget(eventNoticeText, roomId);
          this.releaseVoteTimerIfEnded(roomId, endedTarget);
        } else if (this.isRoomLeftNotice(eventNoticeText, sender)) {
          const leftActor = this.extractLeftUsername(eventNoticeText, sender);
          if (leftActor) {
            this.handlePotentialKickTargetLeft(leftActor, roomId);
          }
          if (this.guardAccount) {
            this.handleGuardUserLeftNotice(acc, roomId, eventNoticeText, sender);
          }
        } else {
          const hasEnteredMatch = this.isRoomEnteredNotice(eventNoticeText, sender);
          const hasEventTypeVarint = typeof sub[2] === 'bigint' || typeof sub[3] === 'bigint';
          const nonChatText = eventNoticeText
            .replace(new RegExp(`^${roomId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s+`, 'i'), '')
            .trim();
          const isNonChatEnterFrame =
            wireBuf.length === 0 &&
            !this.parseVoteKickAnnouncement(eventNoticeText, roomId) &&
            !/\b(leave|left|exit|typing|error|fail|kicked|pong|ack|heartbeat|mute|unmute|ban|unban|topic|role|status)\b/i.test(
              eventNoticeText
            ) &&
            ((Boolean(
              sender &&
                sender.toLowerCase() !== 'room' &&
                sender.toLowerCase() !== 'system' &&
                sender.toLowerCase() !== 'server' &&
                sender.toLowerCase() !== acc.username.toLowerCase()
            )) ||
              (hasEventTypeVarint &&
                Boolean(nonChatText) &&
                nonChatText.toLowerCase() !== acc.username.toLowerCase() &&
                /^[a-z0-9_.-]{2,32}(?:\s|$)/i.test(nonChatText)));
          if (hasEnteredMatch) {
            const enteredName = this.extractEnteredUsername(eventNoticeText, sender);
            if (enteredName) {
              this.clearKickedForReenteredUser(enteredName, roomId);
            }
          }
          if (this.guardAccount && (hasEnteredMatch || isNonChatEnterFrame)) {
            this.handleGuardUserEnteredNotice(acc, roomId, eventNoticeText, sender);
          }
          const parsedFromNotice = this.parseVoteKickAnnouncement(eventNoticeText, roomId);
          const parsedFromSystem =
            !parsedFromNotice && roomEvSystemText !== eventNoticeText
              ? this.parseVoteKickAnnouncement(roomEvSystemText, roomId)
              : null;
          const parsedFromFallback =
            !parsedFromNotice && !parsedFromSystem && roomEvFallbackText !== eventNoticeText
              ? this.parseVoteKickAnnouncement(roomEvFallbackText, roomId)
              : null;
          const parsedVote = parsedFromNotice || parsedFromSystem || parsedFromFallback;
          const parsedVoteText = parsedFromNotice
            ? eventNoticeText
            : parsedFromSystem
              ? roomEvSystemText
              : parsedFromFallback
                ? roomEvFallbackText
                : eventNoticeText;
          if (parsedVote) {
            const packetTsMs = this.extractPacketTimestampMs(env, jsonEv, [sub, wireSub]);
            this.handleDetectedServerVoteKick({
              acc,
              roomId,
              target: parsedVote.target,
              baseDurationMs: parsedVote.durationMs,
              packetTsMs,
              detectedPerfMs,
              eventText: parsedVoteText,
            });
          } else {
            const normalizedSender = sender
              .replace(/^[\s[\](){}<>*_~`"'@:;-]+|[\s[\](){}<>*_~`"'@:;-]+$/g, '')
              .trim()
              .toLowerCase();
            const isSystemRoomSender =
              !normalizedSender ||
              /(?:room|system|server|notice|moderator|mod|admin|migpy|migserver|bot|vote|votekick|kickvote|alert|info|announce|kicknotice|automod)/i.test(
                normalizedSender
              ) ||
              (Boolean(roomId) &&
                roomId.trim().toLowerCase() !== 'unknown' &&
                this.roomsLooselyMatch(normalizedSender, roomId));
            const detectText =
              roomEvSystemText && roomEvSystemText !== eventNoticeText
                ? roomEvSystemText
                : eventNoticeText;
            const looksLikeServerVoteAnnouncement =
              /\ba\s+vote\s+to\s+kick\b|\bvote\s+to\s+kick\s+\S+\s*(?:[:=-]\s*\S|\(\s*\d+\s*\/\s*\d+\s*votes?\s*\)|\b(?:has\s+(?:been\s+)?started|started|initiated|opened|called|requires|votes?\s+needed|\d+\s*\/\s*\d+\s*votes?))|\b(?:is\s+being\s+vote[\s_-]*kicked|is\s+up\s+for\s+(?:a\s+)?(?:vote[\s_-]*kick|kick[\s_-]*vote))\b|\bvote\s+to\s+kick\b.*\b\d{1,6}\s*(?:ms|s|sec|secs|second|seconds|detik|dtk)\s+(?:remaining|left)\b/i.test(
                detectText
              );
            if (
              !this.isOwnSquadAccount(sender) &&
              (isSystemRoomSender || looksLikeServerVoteAnnouncement)
            ) {
              this.tryDetectAndSuicideSquadTarget(roomId, detectText, acc, {
                forceVoteContext: looksLikeServerVoteAnnouncement,
              });
            }
          }
        }
        if (!this.voteKickRun.running || isKickNotice) {
          this.addRoomEvent({
            roomId,
            action: isKickNotice ? 'kicked' : 'message',
            username: sender || 'room',
            text: txt || eventNoticeText,
            receivedBy: acc.username,
          });
        }
      }
      if (!this.voteKickRun.running) {
        this.addLog({
          direction: 'recv',
          accountId: acc.id,
          username: acc.username,
          channel: 'APP_FRAME',
          opcode,
          frameType: 'OP_ROOM_EVENT',
          payload: { roomId, sender, text: txt },
        });
      }
      return;
    }

    // 7. OP_APP_EVENT (138 / 0x8A)
    if (opcode === MIGPY_OPCODES.OP_APP_EVENT) {
      const appBuf = this.extractEnvelopeBodyBuffer(env, [20, 25, 22]);
      const jsonEv = decodeAppEventJson(appBuf);
      if (jsonEv) {
        this.handleAppJsonEvent(acc, jsonEv, env, detectedPerfMs);
        return;
      }
      const sub = parseProtobufMap(appBuf);
      const evtName = sub[1] instanceof Buffer ? sub[1].toString('utf8').replace(/\0/g, '').trim() : '';
      const errName = sub[2] instanceof Buffer ? sub[2].toString('utf8').replace(/\0/g, '').trim() : '';
      acc.lastRecvLabel = `OP_APP(${(evtName || errName || 'proto').slice(0, 28)})`;
      acc.lastRecvAtMs = Date.now();
      const appStrings = this.extractStringsFromProtobuf(appBuf);
      const allAppStrings =
        appStrings.length > 0
          ? appStrings
          : Array.from(new Set([...appStrings, ...this.extractAllEnvelopeStrings(env, raw)]));
      const combinedAppText = this.cleanNoticeText(allAppStrings.join(' '));
      const appRoomHint = acc.activeRoom || this.guardRoomId || this.voteKickConfig.roomId;
      if (!errName) {
        const appEvtText = `${evtName} ${combinedAppText}`.trim();
        const isProtoLeave =
          this.isRoomLeftNotice(appEvtText) ||
          /(leave|left|user_left|member_left|member_remove)/i.test(evtName);
        if (isProtoLeave) {
          const leftActor = this.extractLeftUsername(appEvtText, '');
          if (leftActor) {
            this.handlePotentialKickTargetLeft(leftActor, appRoomHint);
          }
          if (this.guardAccount) {
            this.handleGuardUserLeftNotice(acc, appRoomHint, appEvtText, '');
          }
        } else {
          const readProtoStr = (val: unknown): string => {
            if (val instanceof Buffer) return val.toString('utf8').replace(/\0/g, '').trim();
            if (typeof val === 'bigint') return val.toString();
            return '';
          };
          const evtLowerSelf = evtName.toLowerCase();
          const isProtoSelfJoin =
            !/kick|fail|error|denied|reject/i.test(evtLowerSelf) &&
            /(^|\.|_)(joined|join_self|join_ok|room_joined)$/i.test(evtLowerSelf);
          const enteredActorSelf =
            !isProtoSelfJoin && this.isRoomEnteredNotice(appEvtText)
              ? this.extractEnteredUsername(appEvtText, '') || ''
              : '';
          const isOwnEnterEvent =
            Boolean(enteredActorSelf) &&
            enteredActorSelf.trim().toLowerCase() === acc.username.trim().toLowerCase();
          if (isProtoSelfJoin || isOwnEnterEvent) {
            const fieldRoomCandidates = [readProtoStr(sub[3]), readProtoStr(sub[4]), readProtoStr(sub[2])].filter(
              (s) => s && !['unknown', 'system'].includes(s.toLowerCase()) && s.toLowerCase() !== evtLowerSelf
            );
            const matchedKnownRoom = fieldRoomCandidates.find(
              (cand) =>
                (acc.pendingJoin && this.roomsLooselyMatch(cand, acc.pendingJoin.roomId)) ||
                Array.from(acc.desiredRooms).some((r) => this.roomsLooselyMatch(cand, r)) ||
                (acc.activeRoom && this.roomsLooselyMatch(cand, acc.activeRoom)) ||
                (this.voteKickConfig.roomId && this.roomsLooselyMatch(cand, this.voteKickConfig.roomId))
            );
            const resolvedJoinRoom =
              matchedKnownRoom ||
              acc.pendingJoin?.roomId ||
              (isProtoSelfJoin ? fieldRoomCandidates[0] : '') ||
              acc.activeRoom ||
              this.voteKickConfig.roomId;
            if (
              resolvedJoinRoom &&
              !['unknown', 'system'].includes(resolvedJoinRoom.trim().toLowerCase())
            ) {
              this.recordAccountJoinedRoom(acc, resolvedJoinRoom, {
                aliasRoomId: acc.pendingJoin?.roomId || undefined,
                resolvePendingJoin: true,
                requireNotOnCooldown: true,
              });
            }
          }
          if (
            this.guardAccount &&
            !/\b(leave|left|exit|kick|join_self)\b/i.test(evtName) &&
            (this.isRoomEnteredNotice(appEvtText) ||
              /(enter|join|member_add|presence)/i.test(evtName))
          ) {
            this.handleGuardUserEnteredNotice(acc, appRoomHint, appEvtText, '');
          }
        }
      }
      const parsedVote = !errName
        ? this.parseVoteKickAnnouncement(combinedAppText, acc.activeRoom || this.voteKickConfig.roomId)
        : null;
      if (parsedVote) {
        const packetTsMs = this.extractPacketTimestampMs(env, null, [sub]);
        this.handleDetectedServerVoteKick({
          acc,
          roomId: acc.activeRoom || this.voteKickConfig.roomId,
          target: parsedVote.target,
          baseDurationMs: parsedVote.durationMs,
          packetTsMs,
          detectedPerfMs,
          eventText: combinedAppText,
        });
      } else if (!errName && combinedAppText) {
        this.tryDetectAndSuicideSquadTarget(appRoomHint, `${evtName} ${combinedAppText}`.trim(), acc);
      }
      if (!this.voteKickRun.running || errName) {
        this.addLog({
          direction: 'recv',
          accountId: acc.id,
          username: acc.username,
          channel: 'APP_FRAME',
          opcode,
          frameType: 'OP_APP_EVENT',
          payload: { event: evtName, error: errName || null, text: combinedAppText || undefined },
        });
      }
      if (errName) {
        const hadPendingKick = acc.pendingKickSeq !== null && acc.pendingKickRunId === this.voteKickRunId;
        this.clearPendingKickRetry(acc);
        const isNotInRoom = /KICK_TARGET_NOT_IN_ROOM|USER_NOT_IN_ROOM|NOT_IN_ROOM|NOT_IN_CHANNEL/i.test(
          errName
        );
        const nowErr = Date.now();
        const isExpectedPostLeave =
          isNotInRoom &&
          acc.desiredRooms.size === 0 &&
          Array.from(acc.leftCooldownUntilByRoom.values()).some((until) => until > nowErr);
        const isKickProtoErr = /^KICK_/i.test(errName.trim());
        const isAlreadyInRoomProto =
          !isKickProtoErr &&
          /\bALREADY_IN_ROOM\b|\balready\s+in\s+(?:this\s+|the\s+)?(?:room|channel)\b|\balready\s+joined\b|\bsudah\s+(?:di\s+dalam|masuk)\s+(?:room|channel)\b/i.test(
            `${errName} ${combinedAppText}`.trim()
          );
        if (!isExpectedPostLeave && !isAlreadyInRoomProto) {
          if (hadPendingKick && this.voteKickRun.running) {
            if (this.voteKickRun.succeeded > 0) this.voteKickRun.succeeded -= 1;
            this.voteKickRun.failed += 1;
          }
          acc.lastErrorCode = errName;
          acc.lastError = errName;
          acc.lastErrorAtMs = nowErr;
          this.recordVoteKickServerError(acc, errName);
        }
        const targetRoom = acc.activeRoom || this.voteKickConfig.roomId;
        if (isAlreadyInRoomProto && (acc.pendingJoin || acc.desiredRooms.size > 0)) {
          const alreadyRoom =
            acc.pendingJoin?.roomId ||
            Array.from(acc.desiredRooms)[0] ||
            targetRoom;
          if (alreadyRoom && !['unknown', 'system'].includes(alreadyRoom.trim().toLowerCase())) {
            this.recordAccountJoinedRoom(acc, alreadyRoom, {
              aliasRoomId: acc.pendingJoin?.roomId || undefined,
              resolvePendingJoin: true,
              requireNotOnCooldown: true,
            });
            this.emitNow();
            return;
          }
        }
        const isSenderNotInRoom = this.isSenderNotInRoomMessage(`${errName} ${combinedAppText}`.trim());
        const isSessionErr = this.isSessionOrTokenErrorMessage(`${errName} ${combinedAppText}`.trim());
        if (isSessionErr || isNotInRoom || isSenderNotInRoom) {
          this.invalidateRoutingToken(acc);
        }
        if (isSessionErr) {
          void this.ensureAccountSessionFresh(acc, {
            force: true,
            reconnectUdpOnRefresh: true,
            reconnectRoomId: targetRoom,
          });
        }
        if (acc !== this.guardAccount) {
          if (isSenderNotInRoom) {
            this.handleSenderNotInRoomDesync(acc, targetRoom);
          }
          const errCombined = `${errName} ${combinedAppText}`.trim();
          const absentTarget = isSenderNotInRoom
            ? null
            : this.extractAbsentTargetFromError(errCombined, targetRoom, acc);
          if (absentTarget) {
            const explicitNamed = Boolean(this.extractKnownTargetFromText(errCombined, targetRoom));
            this.recordTargetAbsentInRoom(acc, absentTarget, targetRoom, { explicitNamed });
          }
        }
        if (
          acc.pendingJoin &&
          !/^KICK_/i.test(errName.trim()) &&
          /room|join|channel|capacity|full|ban|rate/i.test(errName)
        ) {
          clearTimeout(acc.pendingJoin.timeoutTimer);
          acc.pendingJoin.resolve(false);
          acc.pendingJoin = null;
        }
        this.addRoomEvent({
          roomId: acc.activeRoom || 'system',
          action: 'error',
          username: acc.username,
          text: errName,
          errorCode: errName,
          receivedBy: acc.username,
        });
        if (this.voteKickRun.running) {
          this.scheduleEmit();
        } else {
          this.emitNow();
        }
      } else {
        const evtLower = evtName.toLowerCase();
        const isRejectedOrVoteAppKick =
          Boolean(this.parseVoteKickAnnouncement(combinedAppText, appRoomHint)) ||
          /KICK_TARGET_NOT_IN_ROOM|TARGET_NOT_IN_ROOM|USER_NOT_IN_ROOM|NOT_IN_ROOM|NOT_IN_CHANNEL/i.test(
            `${evtName} ${combinedAppText}`
          ) ||
          /\b(vote\s+to\s+kick|voted?\s+to\s+kick|voting(?:\s+to\s+kick)?|being\s+voted\s+off|is\s+being\s+voted|start|started|dimulai|pending|in\s+progress|needed|more\s+votes|fail|failed|gagal|immune|expired|cancel|cancelled|canceled|batal|not\s+enough|kurang|denied|permission|forbidden|unauthorized|not\s+allowed|cannot|unable|cooldown|rate\s*limit|error|invalid|not\s+in\s+room|not_in_room|reject|rejected|not\s+kicked|not\s+been\s+kicked|wasn'?t\s+kicked|hasn'?t\s+been\s+kicked|isn'?t\s+kicked|belum\s+terkick|belum\s+di[- ]?kick|tidak\s+di[- ]?kick)\b/i.test(
            `${evtName} ${combinedAppText}`
          );
        const isConfirmedProtoKick =
          !isRejectedOrVoteAppKick &&
          (this.isRoomKickedNotice(combinedAppText) ||
            /^(?:room[._:]|vote[._:]|kick[._:])?(?:user_|member_)?(?:kicked|kick_success|kick_confirmed)$/.test(
              evtLower
            ));
        if (isConfirmedProtoKick) {
          const cand3 = sub[3] instanceof Buffer ? sub[3].toString('utf8').replace(/\0/g, '').trim() : '';
          const cand4 = sub[4] instanceof Buffer ? sub[4].toString('utf8').replace(/\0/g, '').trim() : '';
          const matched =
            this.extractKickedTargetFromNotice(combinedAppText || evtName, acc.activeRoom || undefined) ||
            this.findKickedTargetMatch(cand3, acc.activeRoom || undefined) ||
            this.findKickedTargetMatch(cand4, acc.activeRoom || undefined);
          if (matched) {
            this.markTargetKicked(matched, acc.activeRoom || undefined, { confirmed: true });
          }
          this.releaseVoteTimerIfEnded(appRoomHint, matched);
        } else if (!parsedVote && this.isVoteEndedText(combinedAppText)) {
          const endedTarget = this.extractVoteEndedTarget(combinedAppText, appRoomHint);
          this.releaseVoteTimerIfEnded(appRoomHint, endedTarget);
        }
      }
      return;
    }

    // 8. OP_KICK_VOTE_STATUS (139 / 0x8B) & OP_KICK_RESULT (140 / 0x8C)
    if (opcode === MIGPY_OPCODES.OP_KICK_VOTE_STATUS || opcode === MIGPY_OPCODES.OP_KICK_RESULT) {
      this.clearPendingKickRetry(acc);
      const bodyBuf = this.extractEnvelopeBodyBuffer(env, [20, 22, 25]);
      const jsonEv = decodeAppEventJson(bodyBuf);
      const sub = parseProtobufMap(bodyBuf);
      const strFields = Object.values(sub)
        .filter((v): v is Buffer => v instanceof Buffer)
        .map((b) => b.toString('utf8').replace(/\0/g, '').trim())
        .filter(Boolean);
      const deepStrings = this.extractStringsFromProtobuf(bodyBuf);
      const mergedStrings = Array.from(new Set([...strFields, ...deepStrings]));
      const txt =
        sub[1] instanceof Buffer
          ? sub[1].toString('utf8')
          : sub[3] instanceof Buffer
            ? sub[3].toString('utf8')
            : mergedStrings[0] || opName;

      const kickRoomHint = acc.activeRoom || this.voteKickConfig.roomId;
      const combinedVoteText = [txt, ...mergedStrings].join(' ').trim();
      const parsedVote = this.parseVoteKickAnnouncement(combinedVoteText, kickRoomHint);
      const packetTsMs = this.extractPacketTimestampMs(env, jsonEv, [sub]);

      let confirmedKickResult = false;
      if (opcode === MIGPY_OPCODES.OP_KICK_RESULT) {
        if (jsonEv) {
          this.handleAppJsonEvent(acc, jsonEv, env, detectedPerfMs, {
            forceVoteContext: true,
          });
        }
        if (parsedVote) {
          this.handleDetectedServerVoteKick({
            acc,
            roomId: kickRoomHint,
            target: parsedVote.target,
            baseDurationMs: parsedVote.durationMs,
            packetTsMs,
            detectedPerfMs,
            eventText: combinedVoteText,
          });
        } else {
          const kickRes = this.detectKickedFromResultPayload(acc, jsonEv, mergedStrings, txt);
          confirmedKickResult = kickRes.confirmedKick;
          if (kickRes.confirmedKick) {
            this.releaseVoteTimerIfEnded(kickRoomHint, kickRes.target);
          } else if (this.isVoteEndedText(combinedVoteText)) {
            const endedTarget = this.extractVoteEndedTarget(combinedVoteText, kickRoomHint);
            this.releaseVoteTimerIfEnded(kickRoomHint, endedTarget);
          } else if (combinedVoteText) {
            this.tryDetectAndSuicideSquadTarget(kickRoomHint, combinedVoteText, acc, {
              forceVoteContext: true,
            });
          }
        }
      } else {
        let handledByJson = false;
        if (jsonEv) {
          handledByJson = this.handleAppJsonEvent(acc, jsonEv, env, detectedPerfMs, {
            forceVoteContext: true,
          });
        }
        if (parsedVote) {
          this.handleDetectedServerVoteKick({
            acc,
            roomId: kickRoomHint,
            target: parsedVote.target,
            baseDurationMs: parsedVote.durationMs,
            packetTsMs,
            detectedPerfMs,
            eventText: combinedVoteText,
          });
        } else if (this.isRoomKickedNotice(combinedVoteText)) {
          const matchedKick = this.extractKickedTargetFromNotice(combinedVoteText, kickRoomHint);
          if (matchedKick) {
            confirmedKickResult = true;
            this.markTargetKicked(matchedKick, kickRoomHint, { confirmed: true });
          } else if (!jsonEv) {
            const kickRes = this.detectKickedFromResultPayload(acc, null, mergedStrings, txt);
            confirmedKickResult = kickRes.confirmedKick;
          }
          this.releaseVoteTimerIfEnded(kickRoomHint, matchedKick);
        } else if (this.isVoteEndedText(combinedVoteText)) {
          const endedTarget = this.extractVoteEndedTarget(combinedVoteText, kickRoomHint);
          this.releaseVoteTimerIfEnded(kickRoomHint, endedTarget);
        } else {
          if (combinedVoteText) {
            this.tryDetectAndSuicideSquadTarget(kickRoomHint, combinedVoteText, acc, {
              forceVoteContext: true,
            });
          }
          if (!jsonEv) {
            const kickRes = this.detectKickedFromResultPayload(acc, null, mergedStrings, txt);
            if (kickRes.confirmedKick) {
              confirmedKickResult = true;
              this.releaseVoteTimerIfEnded(kickRoomHint, kickRes.target);
            }
          }
        }
      }

      this.addLog({
        direction: 'recv',
        accountId: acc.id,
        username: acc.username,
        channel: 'SLASH_CMD',
        opcode,
        frameType: opName,
        payload: jsonEv ?? { info: txt, strings: mergedStrings },
      });
      this.addRoomEvent({
        roomId: acc.activeRoom || 'system',
        action: confirmedKickResult ? 'kicked' : 'system',
        username: acc.username,
        text: `${opName}: ${txt}`,
        receivedBy: acc.username,
      });
      return;
    }

    const extraBuf = this.extractEnvelopeBodyBuffer(env, [20, 22, 25]);
    const extraJson =
      (extraBuf.length > 0 ? decodeAppEventJson(extraBuf) : null) ?? decodeAppEventJson(raw);
    if (extraJson) {
      this.handleAppJsonEvent(acc, extraJson, env, detectedPerfMs);
    } else {
      const extraStrings = extraBuf.length > 0 ? this.extractStringsFromProtobuf(extraBuf) : [];
      const allExtraStrings = Array.from(
        new Set([...extraStrings, ...this.extractAllEnvelopeStrings(env, raw)])
      );
      const extraText = this.cleanNoticeText(allExtraStrings.join(' '));
      const hasStrictExtraKickPhrase =
        /\b(has\s+been\s+kicked|was\s+kicked|has\s+been\s+booted|was\s+booted|telah\s+dikick|berhasil\s+dikick|telah\s+dikeluarkan|terkick)\b/i.test(
          extraText
        );
      if (extraText && hasStrictExtraKickPhrase && this.isRoomKickedNotice(extraText)) {
        const matchedKick = this.extractKickedTargetFromNotice(
          extraText,
          acc.activeRoom || this.guardRoomId
        );
        if (matchedKick) {
          this.markTargetKicked(matchedKick, acc.activeRoom || this.guardRoomId, { confirmed: true });
        }
      } else if (
        this.guardAccount &&
        ((extraText && this.isRoomEnteredNotice(extraText)) ||
          ((opcode === 134 || opcode === 135 || opcode === 136) &&
            Boolean(extraText) &&
            !/\b(leave|left|exit|kick|typing|error|fail|pong|ack|heartbeat|mute|unmute|ban|unban|topic|role|status)\b/i.test(
              extraText
            ) &&
            Boolean(this.extractEnteredUsername(extraText))))
      ) {
        this.handleGuardUserEnteredNotice(
          acc,
          acc.activeRoom || this.guardRoomId,
          extraText,
          ''
        );
      }
      const parsedVote = extraText
        ? this.parseVoteKickAnnouncement(extraText, acc.activeRoom || this.voteKickConfig.roomId)
        : null;
      if (parsedVote) {
        const packetTsMs = this.extractPacketTimestampMs(env, null, []);
        this.handleDetectedServerVoteKick({
          acc,
          roomId: acc.activeRoom || this.voteKickConfig.roomId,
          target: parsedVote.target,
          baseDurationMs: parsedVote.durationMs,
          packetTsMs,
          detectedPerfMs,
          eventText: extraText,
        });
      } else if (extraText) {
        this.tryDetectAndSuicideSquadTarget(
          acc.activeRoom || this.voteKickConfig.roomId,
          extraText,
          acc
        );
      }
    }

    this.addLog({
      direction: 'recv',
      accountId: acc.id,
      username: acc.username,
      channel: 'UDP',
      opcode,
      frameType: opName,
      payload: extraJson ?? { bytes: raw.length },
    });
  }

  private handleAppJsonEvent(
    acc: InternalAccount,
    ev: Record<string, unknown>,
    env?: Record<number, bigint | Buffer>,
    detectedPerfMs = getPerfNow(),
    options?: { forceVoteContext?: boolean }
  ): boolean {
    let triggeredVoteTimer = false;
    const eventName =
      typeof ev.event === 'string'
        ? ev.event
        : typeof ev.type === 'string'
          ? ev.type
          : typeof ev.name === 'string'
            ? ev.name
            : '';
    const data = (ev.data && typeof ev.data === 'object' ? ev.data : {}) as Record<string, unknown>;
    const errCode = typeof ev.error === 'string' ? ev.error : typeof data.error === 'string' ? data.error : '';
    const action =
      typeof data.action === 'string'
        ? data.action.toLowerCase()
        : typeof ev.action === 'string'
          ? ev.action.toLowerCase()
          : typeof data.type === 'string'
            ? data.type.toLowerCase()
            : typeof data.event === 'string'
              ? data.event.toLowerCase()
              : '';
    const readStr = (obj: Record<string, unknown>, key: string): string => {
      const val = obj[key];
      return typeof val === 'string' && val.trim() ? val.trim() : '';
    };
    const readActorStr = (obj: Record<string, unknown>, key: string): string => {
      const val = obj[key];
      if (typeof val === 'string' && val.trim()) return val.trim();
      if (typeof val === 'number' && Number.isFinite(val)) return String(val);
      if (val && typeof val === 'object') {
        const rec = val as Record<string, unknown>;
        return (
          readStr(rec, 'username') ||
          readStr(rec, 'userId') ||
          readStr(rec, 'user_id') ||
          readStr(rec, 'name') ||
          (typeof rec.id === 'string' && rec.id.trim()
            ? rec.id.trim()
            : typeof rec.id === 'number' && Number.isFinite(rec.id)
              ? String(rec.id)
              : '')
        );
      }
      return '';
    };
    const nestedVoteCandidate = [
      data.vote,
      data.kickVote,
      data.kick_vote,
      data.voteKick,
      data.vote_kick,
      data.activeVote,
      data.active_vote,
      ev.vote,
      ev.kickVote,
      ev.kick_vote,
    ].find((v) => v && typeof v === 'object' && !Array.isArray(v));
    const nestedVote = (nestedVoteCandidate || {}) as Record<string, unknown>;
    const nestedPayload = (
      ev.payload && typeof ev.payload === 'object'
        ? ev.payload
        : data.payload && typeof data.payload === 'object'
          ? data.payload
          : {}
    ) as Record<string, unknown>;
    const readRoomStr = (obj: Record<string, unknown>, key: string): string => {
      const val = obj[key];
      if (typeof val === 'string' && val.trim()) return val.trim();
      if (typeof val === 'number' && Number.isFinite(val)) return String(val);
      return '';
    };
    const explicitEventRoomId =
      readRoomStr(data, 'roomId') ||
      readRoomStr(data, 'room_id') ||
      readRoomStr(data, 'room') ||
      readRoomStr(nestedVote, 'roomId') ||
      readRoomStr(nestedVote, 'room_id') ||
      readRoomStr(nestedPayload, 'roomId') ||
      readRoomStr(nestedPayload, 'room_id') ||
      readRoomStr(ev, 'roomId') ||
      readRoomStr(ev, 'room_id') ||
      readRoomStr(ev, 'room');
    const roomId =
      explicitEventRoomId ||
      acc.activeRoom ||
      acc.pendingJoin?.roomId ||
      this.voteKickConfig.roomId;

    const statusLower = (
      readStr(data, 'status') ||
      readStr(nestedVote, 'status') ||
      readStr(nestedPayload, 'status') ||
      readStr(ev, 'status')
    ).toLowerCase();
    const evMsgTextRaw =
      readStr(data, 'message') ||
      readStr(data, 'text') ||
      readStr(data, 'body') ||
      readStr(data, 'content') ||
      readStr(data, 'msg') ||
      readStr(data, 'notice') ||
      readStr(data, 'detail') ||
      readStr(data, 'description') ||
      readStr(nestedVote, 'message') ||
      readStr(nestedVote, 'text') ||
      readStr(nestedPayload, 'message') ||
      readStr(nestedPayload, 'text') ||
      readStr(ev, 'message') ||
      readStr(ev, 'text') ||
      readStr(ev, 'body') ||
      readStr(ev, 'msg') ||
      readStr(ev, 'notice');
    const evMsgText = this.cleanNoticeText(evMsgTextRaw);
    const jsonAllStrings = this.cleanNoticeText(
      [evMsgText, ...this.collectJsonStrings(ev)].filter(Boolean).join(' ')
    );
    const isEndedVoteStatus =
      data.kicked === true ||
      ev.kicked === true ||
      nestedVote.kicked === true ||
      ['ended', 'passed', 'failed', 'cancelled', 'canceled', 'expired', 'kicked'].includes(statusLower) ||
      ['ended', 'passed', 'failed', 'cancelled', 'canceled', 'expired', 'kicked'].includes(action) ||
      ['kicked', 'passed'].includes(readStr(data, 'result').toLowerCase()) ||
      ['kicked', 'passed'].includes(readStr(ev, 'result').toLowerCase());
    const parsedFromMsg =
      !errCode && !isEndedVoteStatus && !this.isRoomKickedNotice(evMsgText)
        ? this.parseVoteKickAnnouncement(evMsgText, roomId) ||
          this.parseVoteKickAnnouncement(jsonAllStrings, roomId)
        : null;
    if (parsedFromMsg) {
      const remMsField = Number(data.remainingMs ?? nestedVote.remainingMs ?? ev.remainingMs ?? NaN);
      const remSecField = Number(
        data.remainingSec ??
          data.durationSec ??
          data.seconds ??
          data.timeoutSec ??
          nestedVote.remainingSec ??
          nestedVote.seconds ??
          ev.remainingSec ??
          ev.durationSec ??
          NaN
      );
      const durationMs = Number.isFinite(remMsField) && remMsField > 0
        ? Math.floor(remMsField)
        : Number.isFinite(remSecField) && remSecField > 0
          ? Math.floor(remSecField * 1000)
          : parsedFromMsg.durationMs;
      const targetCand =
        parsedFromMsg.target ||
        readActorStr(data, 'target') ||
        readActorStr(data, 'targetUsername') ||
        readActorStr(data, 'target_username') ||
        readActorStr(data, 'targetUser') ||
        readActorStr(data, 'target_user') ||
        readActorStr(data, 'kickTarget') ||
        readActorStr(data, 'kick_target') ||
        readActorStr(nestedVote, 'target') ||
        readActorStr(nestedVote, 'targetUsername') ||
        readActorStr(nestedVote, 'target_username') ||
        readActorStr(ev, 'target') ||
        null;
      const packetTsMs = this.extractPacketTimestampMs(env ?? {}, ev, []);
      this.handleDetectedServerVoteKick({
        acc,
        roomId,
        target: targetCand,
        baseDurationMs: durationMs,
        packetTsMs,
        detectedPerfMs,
        eventText: evMsgText || jsonAllStrings,
      });
      triggeredVoteTimer = true;
    } else if (!errCode && !isEndedVoteStatus) {
      const voteHintText = `${eventName} ${action} ${evMsgText} ${jsonAllStrings}`;
      const hasVoteKickHint =
        Boolean(options?.forceVoteContext) ||
        /(?:vote[\s_-]*kick|kick[\s_-]*vote|votekick|kickvote)/i.test(voteHintText) ||
        (/(?:vote[sd]?|voting)/i.test(voteHintText) && /kick(?:ed|ing)?/i.test(voteHintText));
      const initiatorCand =
        readActorStr(data, 'initiator') ||
        readActorStr(data, 'startedBy') ||
        readActorStr(data, 'started_by') ||
        readActorStr(data, 'voter') ||
        readActorStr(data, 'by') ||
        readActorStr(data, 'actor') ||
        readActorStr(data, 'requester') ||
        readActorStr(nestedVote, 'initiator') ||
        readActorStr(nestedVote, 'startedBy') ||
        readActorStr(nestedVote, 'started_by') ||
        readActorStr(nestedVote, 'by') ||
        readActorStr(nestedPayload, 'initiator') ||
        readActorStr(nestedPayload, 'startedBy') ||
        readActorStr(ev, 'initiator') ||
        readActorStr(ev, 'startedBy') ||
        readActorStr(ev, 'started_by') ||
        readActorStr(ev, 'by');
      const isSelfInitiatedJson =
        (Boolean(initiatorCand) && Boolean(this.isOwnSquadAccount(initiatorCand))) ||
        this.isOwnSquadVoteInitiator(evMsgText);
      const explicitJsonTarget =
        readActorStr(data, 'target') ||
        readActorStr(data, 'targetUser') ||
        readActorStr(data, 'targetUsername') ||
        readActorStr(data, 'targetName') ||
        readActorStr(data, 'target_user') ||
        readActorStr(data, 'target_username') ||
        readActorStr(data, 'target_name') ||
        readActorStr(data, 'targetUserId') ||
        readActorStr(data, 'target_user_id') ||
        readActorStr(data, 'target_id') ||
        readActorStr(data, 'target_member') ||
        readActorStr(data, 'kickTarget') ||
        readActorStr(data, 'kick_target') ||
        readActorStr(data, 'victim') ||
        readActorStr(data, 'nominee') ||
        readActorStr(data, 'candidate') ||
        readActorStr(data, 'accused') ||
        readActorStr(data, 'kickedUser') ||
        readActorStr(data, 'kicked_user') ||
        readActorStr(data, 'kickedUsername') ||
        readActorStr(data, 'kicked_username') ||
        readActorStr(data, 'subject') ||
        readActorStr(nestedVote, 'target') ||
        readActorStr(nestedVote, 'targetUser') ||
        readActorStr(nestedVote, 'targetUsername') ||
        readActorStr(nestedVote, 'target_user') ||
        readActorStr(nestedVote, 'target_username') ||
        readActorStr(nestedVote, 'targetName') ||
        readActorStr(nestedVote, 'target_name') ||
        readActorStr(nestedVote, 'user') ||
        readActorStr(nestedVote, 'username') ||
        readActorStr(nestedVote, 'userId') ||
        readActorStr(nestedVote, 'user_id') ||
        readActorStr(nestedPayload, 'target') ||
        readActorStr(nestedPayload, 'targetUsername') ||
        readActorStr(nestedPayload, 'target_username') ||
        readActorStr(ev, 'target') ||
        readActorStr(ev, 'targetUser') ||
        readActorStr(ev, 'targetUsername') ||
        readActorStr(ev, 'target_user') ||
        readActorStr(ev, 'target_username') ||
        readActorStr(ev, 'targetName') ||
        readActorStr(ev, 'target_name') ||
        (hasVoteKickHint
          ? readActorStr(data, 'user') ||
            readActorStr(data, 'username') ||
            readActorStr(data, 'userId') ||
            readActorStr(data, 'user_id')
          : '');
      const jsonRemMsField = Number(
        data.remainingMs ?? data.remaining_ms ?? nestedVote.remainingMs ?? nestedVote.remaining_ms ?? ev.remainingMs ?? NaN
      );
      const jsonRemSecField = Number(
        data.remainingSec ??
          data.remaining_sec ??
          data.durationSec ??
          data.duration_sec ??
          data.seconds ??
          data.timeoutSec ??
          nestedVote.remainingSec ??
          nestedVote.remaining_sec ??
          nestedVote.seconds ??
          nestedVote.durationSec ??
          ev.remainingSec ??
          ev.durationSec ??
          NaN
      );
      const jsonDurationMs =
        Number.isFinite(jsonRemMsField) && jsonRemMsField > 0
          ? Math.min(600_000, Math.floor(jsonRemMsField))
          : Number.isFinite(jsonRemSecField) && jsonRemSecField > 0
            ? Math.min(600_000, Math.floor(jsonRemSecField * 1000))
            : 60_000;
      const isExplicitJsonVoteStart =
        ['start', 'started', 'open', 'opened', 'initiated', 'called', 'new'].includes(action) ||
        ['start', 'started', 'open', 'opened', 'initiated', 'called', 'new'].includes(statusLower);
      if (!isSelfInitiatedJson && hasVoteKickHint) {
        const matchedExplicitSquad = explicitJsonTarget
          ? this.isOwnSquadAccount(explicitJsonTarget)
          : undefined;
        if (!isSelfInitiatedJson && initiatorCand) {
          this.recordCounterVoteThreat(initiatorCand, 2);
        } else if (!isSelfInitiatedJson && evMsgText) {
          this.recordCounterVoteThreatFromText(evMsgText, 1);
        }
        if (matchedExplicitSquad) {
          const synthText =
            evMsgText ||
            `${isExplicitJsonVoteStart ? 'A vote to kick started for ' : 'Vote to kick '}${matchedExplicitSquad.username}`;
          const packetTsMs = this.extractPacketTimestampMs(env ?? {}, ev, []);
          this.handleDetectedServerVoteKick({
            acc,
            roomId,
            target: matchedExplicitSquad.username,
            baseDurationMs: jsonDurationMs,
            packetTsMs,
            detectedPerfMs,
            eventText: synthText,
          });
          triggeredVoteTimer = true;
        } else if (evMsgText) {
          this.tryDetectAndSuicideSquadTarget(roomId, evMsgText, acc, {
            forceVoteContext: true,
          });
        }
      } else if (!isSelfInitiatedJson && evMsgText) {
        if (hasVoteKickHint) {
          this.recordCounterVoteThreatFromText(evMsgText, 1);
        }
        this.tryDetectAndSuicideSquadTarget(roomId, evMsgText, acc, {
          forceVoteContext: hasVoteKickHint,
        });
      }
    }

    const eventNameLower = eventName.toLowerCase();
    acc.lastRecvLabel = `JSON(${(eventName || action || errCode || 'ev').slice(0, 28)})`;
    acc.lastRecvAtMs = Date.now();
    const isLeaveAction =
      /\b(leave|left|exit|user_left|member_left|member_remove)\b/i.test(action) ||
      /\b(leave|left|exit|user_left|member_left|member_remove)\b/i.test(eventNameLower) ||
      (!errCode && Boolean(jsonAllStrings) && this.isRoomLeftNotice(jsonAllStrings));
    const isLeaveOrKickAction =
      isLeaveAction || /join_self|kick/i.test(action) || /kick/i.test(eventNameLower);
    const isErrorStatus = /(fail|error|denied|reject)/i.test(statusLower);
    const isSelfJoinAction = [
      'join',
      'joined',
      'join_self',
      'join_ok',
      'enter',
      'room_state',
      'state',
      'snapshot',
      'welcome',
    ].includes(action);
    const isSelfJoinConfirm =
      !errCode &&
      !isLeaveAction &&
      !isErrorStatus &&
      !/kick/i.test(action) &&
      !/kick/i.test(eventNameLower) &&
      (isSelfJoinAction ||
        /(^|\.|_)(joined|join_self|join_ok|room_joined|room_join|room_state|room_snapshot|enter_self)$/i.test(
          eventNameLower
        ));
    const hasMatchingExplicitRoom =
      !errCode &&
      !isLeaveAction &&
      !isErrorStatus &&
      Boolean(explicitEventRoomId) &&
      !['unknown', 'system'].includes(explicitEventRoomId.trim().toLowerCase()) &&
      Boolean(
        (acc.pendingJoin &&
          (this.roomsLooselyMatch(acc.pendingJoin.roomId, explicitEventRoomId) ||
            acc.joinedRooms.size === 0)) ||
          Array.from(acc.desiredRooms).some((r) => this.roomsLooselyMatch(r, explicitEventRoomId))
      );
    if (
      (isSelfJoinConfirm && roomId && !['unknown', 'system'].includes(roomId.trim().toLowerCase())) ||
      hasMatchingExplicitRoom
    ) {
      const confirmRoom = hasMatchingExplicitRoom ? explicitEventRoomId : roomId;
      this.recordAccountJoinedRoom(acc, confirmRoom, {
        aliasRoomId: acc.pendingJoin?.roomId || undefined,
        resolvePendingJoin: true,
        requireNotOnCooldown: true,
      });
    }
    if (!errCode && isLeaveAction) {
      const leftActor =
        (typeof data.username === 'string' && data.username) ||
        (typeof data.user === 'string' && data.user) ||
        (typeof ev.username === 'string' && ev.username) ||
        (typeof ev.user === 'string' && ev.user) ||
        this.extractLeftUsername(jsonAllStrings || '') ||
        '';
      if (leftActor) {
        this.handlePotentialKickTargetLeft(leftActor, roomId);
      }
      if (this.guardAccount) {
        this.handleGuardUserLeftNotice(acc, roomId, jsonAllStrings || leftActor, leftActor);
      }
    } else if (
      !errCode &&
      !isLeaveOrKickAction &&
      (((/room|presence|member|user/i.test(eventNameLower) &&
        /(enter|join|add)/i.test(action)) ||
        /(enter|join|member_add)/i.test(eventNameLower) ||
        (jsonAllStrings && this.isRoomEnteredNotice(jsonAllStrings))))
    ) {
      const enterActor =
        (typeof data.username === 'string' && data.username) ||
        (typeof data.user === 'string' && data.user) ||
        (typeof ev.username === 'string' && ev.username) ||
        this.extractEnteredUsername(jsonAllStrings || '') ||
        '';
      if (
        enterActor &&
        enterActor.trim().toLowerCase() === acc.username.trim().toLowerCase() &&
        roomId &&
        !['unknown', 'system'].includes(roomId.trim().toLowerCase())
      ) {
        this.recordAccountJoinedRoom(acc, roomId, {
          aliasRoomId: acc.pendingJoin?.roomId || undefined,
          resolvePendingJoin: true,
          requireNotOnCooldown: true,
        });
      }
      if (enterActor) {
        this.clearKickedForReenteredUser(enterActor, roomId);
      }
      if (this.guardAccount) {
        this.handleGuardUserEnteredNotice(acc, roomId, jsonAllStrings || enterActor, enterActor);
      }
    }

    const dataResultLower = readStr(data, 'result').toLowerCase();
    const evResultLower = readStr(ev, 'result').toLowerCase();
    const explicitPositiveKickFlag =
      data.kicked === true ||
      ev.kicked === true ||
      nestedVote.kicked === true ||
      data.passed === true ||
      ev.passed === true ||
      nestedVote.passed === true ||
      statusLower === 'kicked' ||
      statusLower === 'passed' ||
      dataResultLower === 'kicked' ||
      dataResultLower === 'passed' ||
      evResultLower === 'kicked' ||
      evResultLower === 'passed';
    const kickCheckText = evMsgText || (explicitPositiveKickFlag ? '' : jsonAllStrings);
    const isKickRejectedOrPending =
      data.success === false ||
      ev.success === false ||
      data.kicked === false ||
      ev.kicked === false ||
      nestedVote.kicked === false ||
      [
        'failed',
        'fail',
        'error',
        'rejected',
        'denied',
        'cancelled',
        'canceled',
        'expired',
        'not_in_room',
        'voting',
        'started',
        'pending',
      ].includes(statusLower) ||
      ['failed', 'fail', 'error', 'rejected', 'denied', 'cancelled', 'canceled', 'expired', 'not_in_room'].includes(
        dataResultLower
      ) ||
      ['failed', 'fail', 'error', 'rejected', 'denied', 'cancelled', 'canceled', 'expired', 'not_in_room'].includes(
        evResultLower
      ) ||
      /KICK_TARGET_NOT_IN_ROOM|TARGET_NOT_IN_ROOM|USER_NOT_IN_ROOM|NOT_IN_ROOM|NOT_IN_CHANNEL/i.test(
        `${errCode} ${statusLower} ${action} ${evMsgText}`
      ) ||
      (kickCheckText
        ? /\b(fail|failed|gagal|immune|expired|cancel|cancelled|canceled|batal|not\s+enough|kurang|denied|permission|forbidden|unauthorized|not\s+allowed|cannot|unable|cooldown|rate\s*limit|not\s+in\s+room|not_in_room|reject|rejected|not\s+kicked|not\s+been\s+kicked|wasn'?t\s+kicked|hasn'?t\s+been\s+kicked|isn'?t\s+kicked|belum\s+terkick|belum\s+di[- ]?kick|tidak\s+di[- ]?kick)\b/i.test(
            kickCheckText
          )
        : false) ||
      (!explicitPositiveKickFlag && Boolean(this.parseVoteKickAnnouncement(evMsgText || jsonAllStrings, roomId)));

    const isPlainChatJsonEvent =
      /(^|\.|_)(chat|message|msg|room_message|say)$/.test(eventNameLower) ||
      ['message', 'chat', 'msg', 'say'].includes(action);
    const hasPositiveKickSignal =
      (eventNameLower === 'room' &&
        (action === 'kicked' || action === 'user_kicked' || action === 'member_kicked')) ||
      /(^|\.|_)(kicked|user_kicked|member_kicked|room_kick|kick_confirmed|kick_success)$/.test(
        eventNameLower
      ) ||
      explicitPositiveKickFlag ||
      (!isPlainChatJsonEvent &&
        (evMsgText
          ? this.isRoomKickedNotice(evMsgText)
          : jsonAllStrings
            ? this.isRoomKickedNotice(jsonAllStrings)
            : false));

    const isKickJsonEvent =
      !errCode && !parsedFromMsg && !isKickRejectedOrPending && hasPositiveKickSignal;

    if (isKickJsonEvent) {
      const explicitSpecificTarget =
        readActorStr(data, 'kickedUser') ||
        readActorStr(data, 'kicked_user') ||
        readActorStr(data, 'kickedUsername') ||
        readActorStr(data, 'kicked_username') ||
        readActorStr(data, 'victim') ||
        readActorStr(data, 'target') ||
        readActorStr(data, 'targetUser') ||
        readActorStr(data, 'target_user') ||
        readActorStr(data, 'targetUsername') ||
        readActorStr(data, 'target_username') ||
        readActorStr(data, 'targetName') ||
        readActorStr(data, 'target_name') ||
        readActorStr(nestedVote, 'kickedUser') ||
        readActorStr(nestedVote, 'kicked_user') ||
        readActorStr(nestedVote, 'target') ||
        readActorStr(nestedVote, 'targetUsername') ||
        readActorStr(nestedVote, 'target_username') ||
        readActorStr(nestedPayload, 'kickedUser') ||
        readActorStr(nestedPayload, 'kicked_user') ||
        readActorStr(nestedPayload, 'target') ||
        readActorStr(nestedPayload, 'targetUsername') ||
        readActorStr(nestedPayload, 'target_username') ||
        readActorStr(ev, 'kickedUser') ||
        readActorStr(ev, 'kicked_user') ||
        readActorStr(ev, 'kickedUsername') ||
        readActorStr(ev, 'kicked_username') ||
        readActorStr(ev, 'victim') ||
        readActorStr(ev, 'target') ||
        readActorStr(ev, 'targetUser') ||
        readActorStr(ev, 'target_user') ||
        readActorStr(ev, 'targetUsername') ||
        readActorStr(ev, 'target_username') ||
        '';
      const genericTarget =
        readActorStr(data, 'username') ||
        readActorStr(data, 'user') ||
        readActorStr(data, 'user_name') ||
        readActorStr(ev, 'username') ||
        readActorStr(ev, 'user') ||
        readActorStr(ev, 'user_name') ||
        '';
      const noticeTarget = this.extractKickedTargetFromNotice(evMsgText || jsonAllStrings, roomId) || '';
      const guardLower = this.guardAccount?.username.trim().toLowerCase() ?? '';
      const cleanSpecific =
        explicitSpecificTarget.trim() && explicitSpecificTarget.trim().toLowerCase() !== guardLower
          ? explicitSpecificTarget.trim()
          : '';
      const cleanGeneric =
        genericTarget.trim() && genericTarget.trim().toLowerCase() !== guardLower
          ? genericTarget.trim()
          : '';
      // If target only came from a generic username/user field, prefer explicit notice subject
      // so the kicker/sender is never marked kicked instead of the kicked target.
      const matched = cleanSpecific || noticeTarget || cleanGeneric || '';
      if (matched) {
        this.markTargetKicked(matched, roomId, { confirmed: true });
      }
      this.addRoomEvent({
        roomId,
        action: 'kicked',
        username: matched || acc.username,
        text: evMsgText || `${matched || 'User'} telah dikick dari room ${roomId}.`,
        receivedBy: acc.username,
      });
      this.releaseVoteTimerIfEnded(roomId, matched || null);
    } else if (
      !errCode &&
      !parsedFromMsg &&
      ((isEndedVoteStatus && (/vote|kick/i.test(eventName) || /vote|kick/i.test(action))) ||
        this.isVoteEndedText(evMsgText || jsonAllStrings))
    ) {
      const endedTarget =
        readStr(data, 'target') ||
        readStr(data, 'targetUser') ||
        readStr(data, 'targetUsername') ||
        readStr(data, 'target_username') ||
        readStr(nestedVote, 'target') ||
        readStr(ev, 'target') ||
        this.extractVoteEndedTarget(evMsgText || jsonAllStrings, roomId);
      this.releaseVoteTimerIfEnded(roomId, endedTarget || null);
    }

    this.addLog({
      direction: 'recv',
      accountId: acc.id,
      username: acc.username,
      channel: 'APP_FRAME',
      opcode: MIGPY_OPCODES.OP_APP_EVENT,
      frameType: eventName || errCode || 'OP_APP_EVENT',
      payload: ev,
    });
    if (errCode) {
      const hadPendingKick = acc.pendingKickSeq !== null && acc.pendingKickRunId === this.voteKickRunId;
      this.clearPendingKickRetry(acc);
      const isNotInRoom = /KICK_TARGET_NOT_IN_ROOM|USER_NOT_IN_ROOM|NOT_IN_ROOM|NOT_IN_CHANNEL/i.test(
        errCode
      );
      const nowErr = Date.now();
      const isExpectedPostLeave =
        isNotInRoom &&
        acc.desiredRooms.size === 0 &&
        Array.from(acc.leftCooldownUntilByRoom.values()).some((until) => until > nowErr);
      const msgText = typeof data.message === 'string' ? data.message : '';
      const errCombinedFull = `${errCode} ${msgText}`.trim();
      const isKickJsonErr = /^KICK_/i.test(errCode.trim());
      const isAlreadyInRoomJson =
        !isKickJsonErr &&
        /\bALREADY_IN_ROOM\b|\balready\s+in\s+(?:this\s+|the\s+)?(?:room|channel)\b|\balready\s+joined\b|\bsudah\s+(?:di\s+dalam|masuk)\s+(?:room|channel)\b/i.test(
          errCombinedFull
        );
      if (!isExpectedPostLeave && !isAlreadyInRoomJson) {
        if (hadPendingKick && this.voteKickRun.running) {
          if (this.voteKickRun.succeeded > 0) this.voteKickRun.succeeded -= 1;
          this.voteKickRun.failed += 1;
        }
        acc.lastErrorCode = errCode;
        const errFormatted = typeof data.message === 'string' ? `${errCode}: ${data.message}` : errCode;
        acc.lastError = errFormatted;
        acc.lastErrorAtMs = nowErr;
        this.recordVoteKickServerError(acc, errFormatted);
      }
      if (isAlreadyInRoomJson && (acc.pendingJoin || acc.desiredRooms.size > 0)) {
        const alreadyRoom =
          acc.pendingJoin?.roomId ||
          (explicitEventRoomId && !['unknown', 'system'].includes(explicitEventRoomId.trim().toLowerCase())
            ? explicitEventRoomId
            : '') ||
          Array.from(acc.desiredRooms)[0] ||
          roomId;
        if (alreadyRoom && !['unknown', 'system'].includes(alreadyRoom.trim().toLowerCase())) {
          this.recordAccountJoinedRoom(acc, alreadyRoom, {
            aliasRoomId: acc.pendingJoin?.roomId || undefined,
            resolvePendingJoin: true,
            requireNotOnCooldown: true,
          });
          this.emitNow();
          return triggeredVoteTimer;
        }
      }
      const isSenderNotInRoom = this.isSenderNotInRoomMessage(errCombinedFull);
      const isSessionErr = this.isSessionOrTokenErrorMessage(errCombinedFull);
      if (isSessionErr || isNotInRoom || isSenderNotInRoom) {
        this.invalidateRoutingToken(acc);
      }
      if (isSessionErr) {
        void this.ensureAccountSessionFresh(acc, {
          force: true,
          reconnectUdpOnRefresh: true,
          reconnectRoomId: roomId,
        });
      }
      if (acc !== this.guardAccount) {
        const explicitTarget =
          (typeof data.kickedUser === 'string' && data.kickedUser.trim()) ||
          (typeof data.victim === 'string' && data.victim.trim()) ||
          (typeof data.target === 'string' && data.target.trim()) ||
          (typeof data.username === 'string' && data.username.trim()) ||
          (typeof data.user === 'string' && data.user.trim()) ||
          (typeof ev.target === 'string' && ev.target.trim()) ||
          (typeof ev.username === 'string' && ev.username.trim()) ||
          (typeof ev.user === 'string' && ev.user.trim()) ||
          undefined;
        if (isSenderNotInRoom) {
          this.handleSenderNotInRoomDesync(acc, roomId);
        }
        const errCombined = errCombinedFull;
        const absentTarget = isSenderNotInRoom
          ? null
          : this.extractAbsentTargetFromError(errCombined, roomId, acc, explicitTarget);
        if (absentTarget) {
          const explicitNamed =
            Boolean(explicitTarget) || Boolean(this.extractKnownTargetFromText(errCombined, roomId));
          this.recordTargetAbsentInRoom(acc, absentTarget, roomId, { explicitNamed });
        }
      }
      if (
        acc.pendingJoin &&
        !isKickJsonErr &&
        /room|join|channel|capacity|full|ban|rate/i.test(errCode)
      ) {
        clearTimeout(acc.pendingJoin.timeoutTimer);
        acc.pendingJoin.resolve(false);
        acc.pendingJoin = null;
      }
      if (this.voteKickRun.running) {
        this.scheduleFastEmit(50);
      } else {
        this.emitNow();
      }
    }
    return triggeredVoteTimer;
  }

  private recordRttSample(acc: InternalAccount, rttMs: number): void {
    const cleanRtt = Math.max(1, Math.min(10_000, Math.round(rttMs)));
    acc.latencyMs = cleanRtt;
    const prevSamples = acc.rttSamplesMs ?? [];
    const nextSamples = [...prevSamples.slice(-7), cleanRtt];
    acc.rttSamplesMs = nextSamples;
    let minVal = nextSamples[0];
    let sum = 0;
    let diffSum = 0;
    for (let i = 0; i < nextSamples.length; i++) {
      const v = nextSamples[i];
      if (v < minVal) minVal = v;
      sum += v;
      if (i > 0) diffSum += Math.abs(v - nextSamples[i - 1]);
    }
    acc.rttMinMs = minVal;
    acc.rttAvgMs = Math.round(sum / nextSamples.length);
    acc.jitterMs = nextSamples.length > 1 ? Math.round(diffSum / (nextSamples.length - 1)) : 0;
    acc.lastRttUpdatedAtMs = Date.now();
  }

  private recordClockSkewSample(
    acc: InternalAccount,
    serverTsMs: number,
    sentWallMs: number | null,
    recvWallMs: number,
    rttMs: number,
    source: 'pong' | 'packet'
  ): void {
    const cleanRtt = Math.max(1, Math.min(10_000, Math.round(rttMs)));
    const midpointMs =
      sentWallMs !== null && source === 'pong'
        ? (sentWallMs + recvWallMs) / 2
        : recvWallMs - cleanRtt / 2;
    const offsetMs = Math.round(serverTsMs - midpointMs);
    // Reject implausible offsets (> 10s) caused by unrelated epoch/unit mismatches
    if (!Number.isFinite(offsetMs) || Math.abs(offsetMs) > 10_000) return;

    const nowMs = Date.now();
    if (
      acc.clockSkewRttMs == null ||
      cleanRtt <= acc.clockSkewRttMs ||
      !acc.clockSkewUpdatedAtMs ||
      nowMs - acc.clockSkewUpdatedAtMs > 60_000
    ) {
      acc.clockSkewMs = offsetMs;
      acc.clockSkewRttMs = cleanRtt;
      acc.clockSkewUpdatedAtMs = nowMs;
    }

    // Keep sliding NTP clock filter window (prefer lowest-RTT pong samples)
    this.clockSkewSamples = [
      ...this.clockSkewSamples.filter((s) => nowMs - s.atMs < 180_000).slice(-11),
      { offsetMs, rttMs: cleanRtt, source, atMs: nowMs },
    ];
    if (source === 'pong') {
      this.applyLiveClockSkewToVoteTimer();
    }
  }

  private computeAccountBlendedRttMs(acc: InternalAccount): number | null {
    const live = typeof acc.latencyMs === 'number' && Number.isFinite(acc.latencyMs) && acc.latencyMs > 0 ? acc.latencyMs : null;
    const avg = typeof acc.rttAvgMs === 'number' && Number.isFinite(acc.rttAvgMs) && acc.rttAvgMs > 0 ? acc.rttAvgMs : null;
    const min = typeof acc.rttMinMs === 'number' && Number.isFinite(acc.rttMinMs) && acc.rttMinMs > 0 ? acc.rttMinMs : null;
    let weightedSum = 0;
    let weightTotal = 0;
    if (live !== null) {
      weightedSum += live * 0.5;
      weightTotal += 0.5;
    }
    if (avg !== null) {
      weightedSum += avg * 0.3;
      weightTotal += 0.3;
    }
    if (min !== null) {
      weightedSum += min * 0.2;
      weightTotal += 0.2;
    }
    return weightTotal > 0 ? weightedSum / weightTotal : null;
  }

  private getKickSyncMetrics(roomId?: string): KickSyncMetrics {
    const nowMs = Date.now();
    const cleanRoom = (roomId || '').trim();
    const readyAccounts = Array.from(this.accounts.values()).filter((a) => a.phase === 'ready');
    const inRoom = cleanRoom
      ? readyAccounts.filter((a) => Boolean(this.findMatchingJoinedRoom(a, cleanRoom)))
      : readyAccounts;
    const pool = inRoom.length > 0 ? inRoom : readyAccounts;
    const freshPool = pool.filter(
      (a) => a.lastRttUpdatedAtMs != null && nowMs - a.lastRttUpdatedAtMs < 120_000
    );
    const metricPool = freshPool.length > 0 ? freshPool : pool;

    const liveList: number[] = [];
    const rttList: number[] = [];
    const minList: number[] = [];
    const jitterList: number[] = [];
    for (const acc of metricPool) {
      if (typeof acc.latencyMs === 'number' && Number.isFinite(acc.latencyMs) && acc.latencyMs > 0) {
        liveList.push(acc.latencyMs);
      }
      const rtt = acc.rttAvgMs ?? acc.latencyMs;
      if (typeof rtt === 'number' && Number.isFinite(rtt) && rtt > 0) rttList.push(rtt);
      if (typeof acc.rttMinMs === 'number' && Number.isFinite(acc.rttMinMs) && acc.rttMinMs > 0) {
        minList.push(acc.rttMinMs);
      } else if (typeof acc.latencyMs === 'number' && Number.isFinite(acc.latencyMs) && acc.latencyMs > 0) {
        minList.push(acc.latencyMs);
      }
      if (typeof acc.jitterMs === 'number' && Number.isFinite(acc.jitterMs) && acc.jitterMs >= 0) {
        jitterList.push(acc.jitterMs);
      }
    }

    const avgLiveMs =
      liveList.length > 0
        ? liveList.reduce((s, v) => s + v, 0) / liveList.length
        : null;
    const rttMs =
      rttList.length > 0
        ? Math.round(rttList.reduce((s, v) => s + v, 0) / rttList.length)
        : null;
    const minRttMs = minList.length > 0 ? Math.min(...minList) : null;
    const jitterMs =
      jitterList.length > 0
        ? Math.round(jitterList.reduce((s, v) => s + v, 0) / jitterList.length)
        : null;
    let blendSum = 0;
    let blendWeight = 0;
    if (avgLiveMs !== null) {
      blendSum += avgLiveMs * 0.5;
      blendWeight += 0.5;
    }
    if (rttMs !== null) {
      blendSum += rttMs * 0.3;
      blendWeight += 0.3;
    }
    if (minRttMs !== null) {
      blendSum += minRttMs * 0.2;
      blendWeight += 0.2;
    }
    const effectiveOneWayBase = blendWeight > 0 ? blendSum / blendWeight : null;
    const oneWayMs =
      effectiveOneWayBase !== null
        ? Math.min(140, Math.max(0, Math.round(effectiveOneWayBase * 0.5)))
        : 0;
    const jitterLeadMs =
      jitterMs !== null && jitterMs > 0 ? Math.min(40, Math.round(jitterMs * 0.5)) : 0;
    const leadMs = Math.min(180, oneWayMs + jitterLeadMs);

    const freshSamples = this.clockSkewSamples.filter((s) => nowMs - s.atMs < 180_000);
    this.clockSkewSamples = freshSamples;
    const recentPongSamples = freshSamples.filter(
      (s) => s.source === 'pong' && nowMs - s.atMs < 60_000
    );
    const pongSamples = freshSamples.filter((s) => s.source === 'pong');
    const skewPool =
      recentPongSamples.length > 0
        ? recentPongSamples
        : pongSamples.length > 0
          ? pongSamples
          : freshSamples;
    let bestSkew: { offsetMs: number; rttMs: number; source: 'pong' | 'packet'; atMs: number } | null = null;
    for (const s of skewPool) {
      if (!bestSkew || s.rttMs < bestSkew.rttMs || (s.rttMs === bestSkew.rttMs && s.atMs > bestSkew.atMs)) {
        bestSkew = s;
      }
    }

    const lossList: number[] = [];
    let totalSendErrors = 0;
    // Aggregate loss/errors across the full active pool so sockets whose pings timed out are never hidden by freshPool
    for (const acc of pool) {
      if (typeof acc.packetLossPct === 'number' && Number.isFinite(acc.packetLossPct)) {
        lossList.push(acc.packetLossPct);
      }
      totalSendErrors += acc.udpSendErrors ?? 0;
    }
    const lossPct =
      lossList.length > 0
        ? Math.round(lossList.reduce((s, v) => s + v, 0) / lossList.length)
        : null;

    return {
      rttMs,
      minRttMs,
      jitterMs,
      oneWayMs,
      jitterLeadMs,
      leadMs,
      skewMs: bestSkew?.offsetMs ?? 0,
      skewSamples: skewPool.length,
      source: bestSkew ? bestSkew.source : 'none',
      updatedAtMs: bestSkew?.atMs ?? null,
      lossPct,
      udpSendErrors: totalSendErrors,
    };
  }

  private getKickOneWayLeadMs(roomId?: string): number {
    const sync = this.getKickSyncMetrics(roomId);
    return sync.leadMs ?? sync.oneWayMs;
  }

  private getAccountKickLeadMs(acc: InternalAccount, fallback: KickSyncMetrics): number {
    const isFresh =
      acc.lastRttUpdatedAtMs != null && Date.now() - acc.lastRttUpdatedAtMs < 120_000;
    const blendedOwn = this.computeAccountBlendedRttMs(acc);
    const fallbackRtt = fallback.rttMs ?? fallback.minRttMs;
    const baseRtt =
      blendedOwn !== null && isFresh
        ? blendedOwn
        : fallbackRtt ?? blendedOwn;
    if (baseRtt === null || !Number.isFinite(baseRtt) || baseRtt <= 0) return 0;
    const jitter =
      typeof acc.jitterMs === 'number' && Number.isFinite(acc.jitterMs) && acc.jitterMs >= 0 && isFresh
        ? acc.jitterMs
        : (fallback.jitterMs ?? 0);
    const oneWay = baseRtt * 0.5;
    const jitterBuf = jitter > 0 ? Math.min(40, jitter * 0.5) : 0;
    return Math.min(180, Math.max(0, Math.round(oneWay + jitterBuf)));
  }

  private computeLatencyAlignedWaitMs(
    baseDelayMs: number,
    roomId: string,
    options?: {
      mode?: 'countdown' | 'gap';
      fromAcc?: InternalAccount | null;
      toAcc?: InternalAccount | null;
      prevLeadMs?: number | null;
      sync?: KickSyncMetrics;
    }
  ): { effectiveMs: number; leadMs: number; adjustmentMs: number } {
    if (!Number.isFinite(baseDelayMs) || baseDelayMs <= 0) {
      return { effectiveMs: 0, leadMs: 0, adjustmentMs: 0 };
    }
    const sync = options?.sync ?? this.getKickSyncMetrics(roomId);
    const mode = options?.mode ?? 'countdown';
    const roundSubMs = (val: number) => Math.max(0, Math.round(val * 10_000) / 10_000);

    if (mode === 'countdown') {
      const leadMs = options?.toAcc
        ? this.getAccountKickLeadMs(options.toAcc, sync)
        : (sync.leadMs ?? sync.oneWayMs);
      const effectiveLead = Math.min(180, Math.max(0, leadMs));
      return {
        effectiveMs: roundSubMs(baseDelayMs - effectiveLead),
        leadMs: effectiveLead,
        adjustmentMs: -Math.min(effectiveLead, baseDelayMs),
      };
    }

    const fromLead =
      typeof options?.prevLeadMs === 'number' && Number.isFinite(options.prevLeadMs)
        ? Math.min(180, Math.max(0, options.prevLeadMs))
        : options?.fromAcc
          ? this.getAccountKickLeadMs(options.fromAcc, sync)
          : (sync.leadMs ?? sync.oneWayMs);
    const toLead = options?.toAcc
      ? this.getAccountKickLeadMs(options.toAcc, sync)
      : (sync.leadMs ?? sync.oneWayMs);
    const delta = toLead - fromLead; // >0 means next socket/wave is slower -> wait less; <0 means faster -> wait slightly more
    const adjustment =
      delta >= 0
        ? -Math.min(delta, baseDelayMs)
        : Math.min(-delta, Math.min(35, baseDelayMs * 0.5));
    return {
      effectiveMs: roundSubMs(baseDelayMs + adjustment),
      leadMs: toLead,
      adjustmentMs: roundSubMs(Math.abs(adjustment)) * (adjustment < 0 ? -1 : 1),
    };
  }

  private applyLiveClockSkewToVoteTimer(): void {
    if (
      this.destroyed ||
      !this.voteTimer.running ||
      this.voteTimer.source !== 'server_vote' ||
      this.voteTimer.triggeredKickAll ||
      this.voteTimerDeadlinePerfMs === null ||
      this.voteTimerDetectedWallMs === null ||
      this.voteTimerPacketTsMs === null
    ) {
      return;
    }
    const roomId = this.voteTimer.detectedRoomId || this.voteKickConfig.roomId;
    const updatedSync = this.getKickSyncMetrics(roomId);
    const maxPlausibleTransitMs = Math.max(1500, (updatedSync.rttMs ?? 200) * 3);
    const correctedAgeRaw =
      this.voteTimerDetectedWallMs + updatedSync.skewMs - this.voteTimerPacketTsMs;
    if (!Number.isFinite(correctedAgeRaw) || correctedAgeRaw < 0 || correctedAgeRaw > maxPlausibleTransitMs) {
      return;
    }
    const correctedAgeMs = Math.max(0, Math.min(this.voteTimer.initialMs, Math.round(correctedAgeRaw)));
    const deltaLagMs = correctedAgeMs - this.voteTimer.detectedLagMs;
    if (Math.abs(deltaLagMs) < 3) {
      // Still keep displayed skew & lead fresh without churning timers
      this.voteTimer.clockSkewMs = updatedSync.skewMs;
      this.voteTimer.oneWayLeadMs = updatedSync.leadMs ?? updatedSync.oneWayMs;
      return;
    }
    this.voteTimerDeadlinePerfMs -= deltaLagMs;
    this.voteTimer.detectedLagMs = correctedAgeMs;
    this.voteTimer.clockSkewMs = updatedSync.skewMs;
    this.voteTimer.oneWayLeadMs = updatedSync.leadMs ?? updatedSync.oneWayMs;
    const remPerf = Math.max(0, Math.round(this.voteTimerDeadlinePerfMs - getPerfNow()));
    const nowWall = Date.now();
    this.voteTimer.remainingMs = remPerf;
    this.voteTimer.serverDeadlineMs = remPerf > 0 ? nowWall + remPerf : null;
    this.voteTimer.updatedAtServerMs = nowWall;
    this.scheduleVoteTimerChecks();
    this.scheduleFastEmit(25);
  }

  private sendPingForAccount(acc: InternalAccount): void {
    if (acc.phase !== 'ready' || !acc.udpSocket || !acc.udpSessionId || !acc.sessionKey) return;
    if (acc.pingTimeoutTimer) {
      clearTimeout(acc.pingTimeoutTimer);
      acc.pingTimeoutTimer = null;
    }
    const pingBody = encodePingBody(acc.clientNonce);
    const wallNow = Date.now();
    if (
      acc.lastPingSentPerfMs !== null &&
      acc.lastPingSentWallMs != null &&
      wallNow - acc.lastPingSentWallMs >= 1_500
    ) {
      // Previous OP_PING timed out (>=1.5s) with no OP_PONG — record as dropped
      const win = acc.pingWindow ?? (acc.pingWindow = []);
      win.push(false);
      if (win.length > 20) win.shift();
      const lost = win.reduce((n, ok) => n + (ok ? 0 : 1), 0);
      acc.packetLossPct = Math.round((lost / win.length) * 100);
      this.scheduleEmit();
    }
    acc.lastPingSentPerfMs = getPerfNow();
    acc.lastPingSentWallMs = wallNow;
    acc.lastAutoPingAtMs = wallNow;
    acc.lastPingSentAt = nowIso();
    const sentSocket = acc.udpSocket;
    acc.pingTimeoutTimer = setTimeout(() => {
      acc.pingTimeoutTimer = null;
      if (
        this.destroyed ||
        this.accounts.get(acc.id) !== acc ||
        acc.udpSocket !== sentSocket ||
        acc.lastPingSentWallMs !== wallNow ||
        acc.lastPingSentPerfMs === null
      ) {
        return;
      }
      const win = acc.pingWindow ?? (acc.pingWindow = []);
      win.push(false);
      if (win.length > 20) win.shift();
      const lost = win.reduce((n, ok) => n + (ok ? 0 : 1), 0);
      acc.packetLossPct = Math.round((lost / win.length) * 100);
      acc.lastPingSentPerfMs = null;
      acc.lastPingSentWallMs = null;
      this.scheduleEmit();
    }, 1_500);
    if (typeof acc.pingTimeoutTimer.unref === 'function') acc.pingTimeoutTimer.unref();
    this.sendAuthenticatedFrame({
      acc,
      opcode: MIGPY_OPCODES.OP_PING,
      bodyFieldNumber: 14,
      bodyBytes: pingBody,
      reliable: false,
      roomId: '',
      frameType: 'OP_PING',
      logPayload: { sessionId: acc.udpSessionId.toString() },
    });
  }

  private maybeAutoPingForSync(acc: InternalAccount, minGapMs = 5_000): void {
    if (this.destroyed || acc.phase !== 'ready' || !acc.udpSocket) return;
    const nowMs = Date.now();
    // Avoid overwriting an in-flight ping timestamp
    if (acc.lastPingSentWallMs != null && nowMs - acc.lastPingSentWallMs < 1_500) return;
    if (acc.lastAutoPingAtMs != null && nowMs - acc.lastAutoPingAtMs < minGapMs) return;
    try {
      this.sendPingForAccount(acc);
    } catch {
      // ignore transient UDP errors during auto-probe
    }
  }

  private maybeAutoPingRoom(roomId?: string, minGapMs = 5_000): void {
    const cleanRoom = (roomId || '').trim();
    const readyAccounts = Array.from(this.accounts.values()).filter((a) => a.phase === 'ready');
    const inRoom = cleanRoom
      ? readyAccounts.filter((a) => Boolean(this.findMatchingJoinedRoom(a, cleanRoom)))
      : readyAccounts;
    const pool = inRoom.length > 0 ? inRoom : readyAccounts;
    for (const acc of pool) {
      this.maybeAutoPingForSync(acc, minGapMs);
    }
  }

  private startKeepAliveAndWatchdog(acc: InternalAccount): void {
    if (acc.heartbeatTimer) clearInterval(acc.heartbeatTimer);
    if (acc.watchdogTimer) clearInterval(acc.watchdogTimer);
    if (this.destroyed) return;

    acc.lastIncomingAtMs = Date.now();
    acc.heartbeatTimer = setInterval(() => {
      if (this.destroyed || acc.phase !== 'ready' || !acc.udpSocket) return;
      try {
        this.sendPingForAccount(acc);
        this.scheduleEmit();
      } catch {
        // watchdog handles dead link
      }
    }, this.config.heartbeatIntervalMs);

    acc.watchdogTimer = setInterval(() => {
      if (this.destroyed || acc.phase !== 'ready' || acc.manualDisconnect) return;
      const lastIn = acc.lastIncomingAtMs ?? 0;
      if (Date.now() - lastIn >= this.config.watchdogTimeoutMs) {
        this.closeUdpSocketOnly(acc);
        if (!this.destroyed && !acc.manualDisconnect && acc.autoReconnect && acc.token) {
          acc.phase = 'reconnecting';
          acc.reconnectAttempt += 1;
          acc.lastError = 'Watchdog timeout 90s. Menyambungkan ulang...';
          this.emitNow();
          acc.reconnectTimer = setTimeout(() => {
            acc.reconnectTimer = null;
            if (!this.destroyed && !acc.manualDisconnect && acc.token) {
              this.startUdpHandshake(acc, 0);
            }
          }, 1000);
        }
      }
    }, this.config.watchdogCheckMs);
  }

  public sendManualPing(accountId?: string): number {
    const cleanAccountId = accountId && accountId !== 'ALL' ? accountId : undefined;
    const targets = cleanAccountId
      ? [this.accounts.get(cleanAccountId)].filter((a): a is InternalAccount => Boolean(a))
      : Array.from(this.accounts.values());

    let count = 0;
    for (const acc of targets) {
      if (acc.phase === 'ready' && acc.udpSocket) {
        this.sendPingForAccount(acc);
        count += 1;
      }
    }
    if (count === 0) {
      throw new Error('Belum ada socket berstatus ready.');
    }
    this.scheduleEmit();
    return count;
  }

  /**
   * REST Room Participants: GET /v1/rooms/{roomId}/users (LIST USER)
   */
  private normalizeRoomKey(roomIdRaw: string): string {
    return roomIdRaw.trim().toLowerCase().replace(/\s+/g, ' ');
  }

  private getCachedCanonicalRoomId(roomIdRaw: string): string | null {
    const norm = this.normalizeRoomKey(roomIdRaw);
    if (!norm) return null;
    return (
      this.canonicalRoomIdByKey.get(norm) ||
      this.canonicalRoomIdByKey.get(norm.replace(/[\s-]+/g, '-')) ||
      null
    );
  }

  private roomsLooselyMatch(aRaw: string, bRaw: string): boolean {
    const a = this.normalizeRoomKey(aRaw);
    const b = this.normalizeRoomKey(bRaw);
    if (!a || !b) return false;
    if (a === b) return true;
    const aHyphen = a.replace(/[\s-]+/g, '-');
    const bHyphen = b.replace(/[\s-]+/g, '-');
    if (aHyphen === bHyphen) return true;
    const canonA =
      this.canonicalRoomIdByKey.get(a) || this.canonicalRoomIdByKey.get(aHyphen);
    const canonB =
      this.canonicalRoomIdByKey.get(b) || this.canonicalRoomIdByKey.get(bHyphen);
    if (canonA && canonB) {
      const ca = this.normalizeRoomKey(canonA);
      const cb = this.normalizeRoomKey(canonB);
      return ca === cb || ca.replace(/[\s-]+/g, '-') === cb.replace(/[\s-]+/g, '-');
    }
    if (canonA) {
      const ca = this.normalizeRoomKey(canonA);
      return ca === b || ca.replace(/[\s-]+/g, '-') === bHyphen;
    }
    if (canonB) {
      const cb = this.normalizeRoomKey(canonB);
      return cb === a || cb.replace(/[\s-]+/g, '-') === aHyphen;
    }
    return false;
  }

  private rememberCanonicalRoomId(rawName: string, canonicalRoomId: string): void {
    const canonical = canonicalRoomId.trim();
    if (!canonical || canonical === '0' || ['unknown', 'system'].includes(canonical.toLowerCase())) return;
    const canonKey = this.normalizeRoomKey(canonical);
    this.canonicalRoomIdByKey.set(canonKey, canonical);
    this.canonicalRoomIdByKey.set(canonKey.replace(/[\s-]+/g, '-'), canonical);
    const rawKey = this.normalizeRoomKey(rawName);
    if (rawKey && rawKey !== '0' && !['unknown', 'system'].includes(rawKey)) {
      this.canonicalRoomIdByKey.set(rawKey, canonical);
      this.canonicalRoomIdByKey.set(rawKey.replace(/[\s-]+/g, '-'), canonical);
    }
  }

  private recordAccountJoinedRoom(
    acc: InternalAccount,
    roomIdRaw: string,
    opts?: {
      aliasRoomId?: string;
      resolvePendingJoin?: boolean;
      requireNotOnCooldown?: boolean;
    }
  ): boolean {
    const roomId = roomIdRaw.trim();
    if (!roomId || ['unknown', 'system'].includes(roomId.toLowerCase())) return false;
    const isWantedRoom = Array.from(acc.desiredRooms).some((r) =>
      this.roomsLooselyMatch(r, roomId)
    );
    if (opts?.requireNotOnCooldown && !isWantedRoom) {
      const nowMs = Date.now();
      const roomLower = roomId.toLowerCase();
      let leftUntil = acc.leftCooldownUntilByRoom.get(roomLower) ?? 0;
      if (leftUntil <= nowMs) {
        for (const [leftKey, until] of acc.leftCooldownUntilByRoom.entries()) {
          if (until > nowMs && this.roomsLooselyMatch(leftKey, roomId)) {
            leftUntil = until;
            break;
          }
        }
      }
      if (nowMs < leftUntil) return false;
    }

    const isPendingJoinMatch = Boolean(
      acc.pendingJoin &&
        (this.roomsLooselyMatch(acc.pendingJoin.roomId, roomId) ||
          acc.joinedRooms.size === 0)
    );

    this.rememberCanonicalRoomId(roomId, roomId);
    if (opts?.aliasRoomId?.trim()) {
      this.rememberCanonicalRoomId(opts.aliasRoomId.trim(), roomId);
    }
    if (acc.pendingJoin?.roomId && isPendingJoinMatch) {
      this.rememberCanonicalRoomId(acc.pendingJoin.roomId, roomId);
    }
    for (const desired of acc.desiredRooms) {
      if (this.roomsLooselyMatch(desired, roomId)) {
        this.rememberCanonicalRoomId(desired, roomId);
      }
    }

    for (const existingJoined of Array.from(acc.joinedRooms)) {
      if (existingJoined !== roomId && this.roomsLooselyMatch(existingJoined, roomId)) {
        acc.joinedRooms.delete(existingJoined);
      }
    }
    const prevActive = (acc.activeRoom || '').trim();
    acc.joinedRooms.add(roomId);
    acc.desiredRooms.add(roomId);
    if (!prevActive || prevActive !== roomId) {
      acc.activeRoom = roomId;
      this.clearPendingKickRetry(acc);
      this.invalidateRoutingToken(acc);
      if (acc.udpSessionId && acc.sessionKey && acc.sessionKey.length > 0) {
        this.getOrCreateRoutingToken(acc, roomId, true);
      }
    }
    if (opts?.resolvePendingJoin && acc.pendingJoin && isPendingJoinMatch) {
      clearTimeout(acc.pendingJoin.timeoutTimer);
      acc.pendingJoin.resolve(true);
      acc.pendingJoin = null;
    }
    return true;
  }

  private buildRoomIdWireCandidates(roomIdRaw: string, extraAliasRoomId?: string): string[] {
    const requested = roomIdRaw.trim();
    const alias = (extraAliasRoomId || '').trim();
    if (!requested && !alias) return [];
    const candidates: string[] = [];
    const pushUnique = (val: string) => {
      const clean = val.trim();
      if (!clean) return;
      if (!candidates.includes(clean)) candidates.push(clean);
    };
    const pushVariants = (seed: string) => {
      const clean = seed.trim();
      if (!clean) return;
      pushUnique(clean);
      const lower = clean.toLowerCase();
      if (lower !== clean) {
        pushUnique(lower);
      }
      if (/\s/.test(lower)) {
        pushUnique(lower.replace(/\s+/g, '-'));
        pushUnique(lower.replace(/\s+/g, '_'));
        pushUnique(lower.replace(/\s+/g, ''));
      }
    };
    const cached = requested ? this.getCachedCanonicalRoomId(requested) : null;
    if (cached) pushVariants(cached);
    const cachedAlias = alias ? this.getCachedCanonicalRoomId(alias) : null;
    if (cachedAlias) pushVariants(cachedAlias);
    if (requested) pushVariants(requested);
    if (alias && alias !== requested) pushVariants(alias);
    return candidates;
  }

  private extractCanonicalRoomIdFromRest(
    body: Record<string, unknown>,
    fallbackRoomId: string
  ): { roomId: string; roomName: string } {
    const dataObj =
      body.data && typeof body.data === 'object' && !Array.isArray(body.data)
        ? (body.data as Record<string, unknown>)
        : null;
    const roomObj =
      dataObj?.room && typeof dataObj.room === 'object' && !Array.isArray(dataObj.room)
        ? (dataObj.room as Record<string, unknown>)
        : null;
    const pickStr = (...vals: unknown[]) => {
      for (const v of vals) {
        if (typeof v === 'string' && v.trim()) return v.trim();
        if (typeof v === 'number' && Number.isFinite(v)) return String(v);
      }
      return '';
    };
    const serverRoomId = pickStr(
      dataObj?.roomId,
      dataObj?.room_id,
      dataObj?.slug,
      roomObj?.roomId,
      roomObj?.room_id,
      roomObj?.slug,
      roomObj?.id,
      body.roomId,
      body.room_id,
      body.slug
    );
    const serverRoomName = pickStr(
      dataObj?.roomName,
      dataObj?.room_name,
      dataObj?.name,
      roomObj?.roomName,
      roomObj?.room_name,
      roomObj?.name,
      fallbackRoomId
    );
    return {
      roomId: serverRoomId || fallbackRoomId,
      roomName: serverRoomName || fallbackRoomId,
    };
  }

  private findMatchingJoinedRoom(acc: InternalAccount, requestedRoomRaw: string): string | null {
    const requested = requestedRoomRaw.trim();
    if (!requested) return null;
    const candidates = [
      ...(acc.activeRoom ? [acc.activeRoom] : []),
      ...Array.from(acc.joinedRooms),
    ]
      .map((r) => r.trim())
      .filter(Boolean);
    const reqLower = requested.toLowerCase();
    return (
      candidates.find((c) => c.toLowerCase() === reqLower) ||
      candidates.find((c) => this.roomsLooselyMatch(c, requested)) ||
      null
    );
  }

  private resolveCanonicalJoinedRoom(acc: InternalAccount, requestedRoomRaw: string): string {
    const requested = requestedRoomRaw.trim();
    return (
      this.findMatchingJoinedRoom(acc, requested) ||
      this.resolveRoomIdFromActiveSockets(requested) ||
      requested
    );
  }

  private resolveRoomIdFromActiveSockets(requestedRoomRaw: string): string {
    const requested = requestedRoomRaw.trim();
    if (!requested) return '';
    for (const acc of this.accounts.values()) {
      const matched = this.findMatchingJoinedRoom(acc, requested);
      if (matched) return matched;
    }
    if (this.guardAccount) {
      const matched = this.findMatchingJoinedRoom(this.guardAccount, requested);
      if (matched) return matched;
    }
    const normKey = this.normalizeRoomKey(requested);
    const cached =
      this.canonicalRoomIdByKey.get(normKey) ||
      this.canonicalRoomIdByKey.get(normKey.replace(/[\s-]+/g, '-'));
    if (cached) return cached;
    for (const room of this.rooms.values()) {
      if (
        this.roomsLooselyMatch(room.roomId, requested) ||
        (room.roomName && this.roomsLooselyMatch(room.roomName, requested))
      ) {
        return room.roomId;
      }
    }
    return requested;
  }

  public async fetchRoomUsers(
    roomIdRaw: string,
    opts?: { skipEmit?: boolean }
  ): Promise<RoomDetails> {
    const requestedRoom = roomIdRaw.trim();
    if (!requestedRoom) throw new Error('Nama Room wajib diisi.');
    const roomId = this.resolveRoomIdFromActiveSockets(requestedRoom);
    const dedupKey = this.normalizeRoomKey(roomId);

    const existingPromise = this.inFlightRoomUsers.get(dedupKey);
    if (existingPromise) {
      const details = await existingPromise;
      if (!opts?.skipEmit) {
        this.emitNow();
      }
      return details;
    }

    const runFetch = async (): Promise<RoomDetails> => {
      const joinedCandidates: InternalAccount[] = [];
      const readyCandidates: InternalAccount[] = [];
      const otherCandidates: InternalAccount[] = [];
      for (const a of this.accounts.values()) {
        if (!a.token) continue;
        if (a.phase === 'ready' && this.isAccountInRoom(a, roomId)) {
          joinedCandidates.push(a);
        } else if (a.phase === 'ready') {
          readyCandidates.push(a);
        } else {
          otherCandidates.push(a);
        }
      }
      const authCandidates = [...joinedCandidates, ...readyCandidates, ...otherCandidates].slice(0, 3);
      if (authCandidates.length === 0) {
        throw new Error('Login minimal 1 akun terlebih dahulu untuk mengambil LIST USER.');
      }

      const wireCandidates = this.buildRoomIdWireCandidates(requestedRoom, roomId);
      let lastError = `Gagal mengambil daftar user room "${roomId}".`;

      for (const wireRoomId of wireCandidates) {
        const url = `${this.config.restBaseUrl}/v1/rooms/${encodeURIComponent(wireRoomId)}/users`;
        let shouldTryNextWireCandidate = false;

        for (const authAcc of authCandidates) {
          if (!authAcc.token) continue;
          let retriedAuth = false;
          while (true) {
            const controller = new AbortController();
            const timer = setTimeout(() => controller.abort(), 4500);
            try {
              const res = await fetch(url, {
                method: 'GET',
                headers: buildRestAuthHeaders({
                  token: authAcc.token,
                  tokenType: authAcc.tokenType,
                  cookies: authAcc.loginCookies,
                  loginHeaders: authAcc.loginHeaders,
                  hasJsonBody: false,
                }),
                signal: controller.signal,
              });
              const body = (await res.json()) as Record<string, unknown>;
              const dataObj = (body.data && typeof body.data === 'object' ? body.data : {}) as Record<string, unknown>;
              if (!res.ok) {
                if ((res.status === 401 || res.status === 403) && !retriedAuth) {
                  retriedAuth = true;
                  clearTimeout(timer);
                  const ok = await this.ensureAccountSessionFresh(authAcc, { force: true });
                  if (ok && authAcc.token) continue;
                }
                lastError =
                  typeof dataObj.message === 'string'
                    ? dataObj.message
                    : `Gagal mengambil daftar user (${res.status})`;
                if (res.status === 404 || res.status === 400) {
                  shouldTryNextWireCandidate = true;
                  break;
                }
                break;
              }
              this.mergeRestSessionState(authAcc, res.headers, dataObj);

              const { roomId: serverRoomId, roomName: serverRoomName } =
                this.extractCanonicalRoomIdFromRest(body, wireRoomId);
            this.rememberCanonicalRoomId(requestedRoom, serverRoomId);
            if (wireRoomId !== serverRoomId) {
              this.rememberCanonicalRoomId(wireRoomId, serverRoomId);
            }

            const rawUsers = this.extractRoomUsersArray(body) ?? [];

            const seenUserLower = new Set<string>();
            const participants: RoomParticipant[] = [];
            for (let i = 0; i < rawUsers.length; i++) {
              const raw = rawUsers[i];
              const username = this.extractRoomUserName(raw);
              if (!username) continue;
              const u = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
              const lower = username.toLowerCase();
              if (seenUserLower.has(lower)) continue;
              seenUserLower.add(lower);
              participants.push({
                username,
                role: typeof u.role === 'string' || typeof u.role === 'number' ? u.role : undefined,
                level: typeof u.level === 'number' ? u.level : typeof u.userLevel === 'number' ? u.userLevel : undefined,
                status: typeof u.status === 'string' ? u.status : undefined,
                badge: typeof u.badge === 'string' ? u.badge : undefined,
              });
            }
            participants.sort((a, b) => compareUsernames(a.username, b.username));

            const details: RoomDetails = {
              roomId: serverRoomId,
              roomName: serverRoomName || requestedRoom,
              owner: '',
              description: '',
              users: participants,
              updatedAt: nowIso(),
              queriedBy: authAcc.username,
            };

            for (const existingKey of Array.from(this.rooms.keys())) {
              if (existingKey !== serverRoomId && this.roomsLooselyMatch(existingKey, serverRoomId)) {
                this.rooms.delete(existingKey);
              }
            }
            this.rooms.set(serverRoomId, details);

            const presentSet = new Set(participants.map((p) => p.username.toLowerCase()));
            const matchesConfiguredRoom =
              Boolean(this.voteKickConfig.roomId.trim()) &&
              (this.roomsLooselyMatch(this.voteKickConfig.roomId, serverRoomId) ||
                this.roomsLooselyMatch(this.voteKickConfig.roomId, requestedRoom));
            for (const squadAcc of this.accounts.values()) {
              if (squadAcc.phase !== 'ready' || squadAcc === this.guardAccount) continue;
              const accUserLower = squadAcc.username.toLowerCase();
              const accIdLower = (squadAcc.userId || '').trim().toLowerCase();
              if (!presentSet.has(accUserLower) && (!accIdLower || !presentSet.has(accIdLower))) continue;
              const wantsThisRoom = Array.from(squadAcc.desiredRooms).some(
                (r) =>
                  this.roomsLooselyMatch(r, serverRoomId) ||
                  this.roomsLooselyMatch(r, requestedRoom)
              );
              if (!wantsThisRoom && !matchesConfiguredRoom) continue;
              this.recordAccountJoinedRoom(squadAcc, serverRoomId, {
                aliasRoomId: requestedRoom,
                resolvePendingJoin: true,
                requireNotOnCooldown: true,
              });
            }

            // Do not mark targets as kicked merely because they are absent from a REST roster snapshot;
            // only confirmed server kick events should mark kickedTargets.

            this.addLog({
              direction: 'recv',
              accountId: authAcc.id,
              username: authAcc.username,
              channel: 'REST',
              frameType: `GET /v1/rooms/${serverRoomId}/users`,
              payload: { roomId: serverRoomId, count: participants.length },
              silent: Boolean(opts?.skipEmit),
            });
            if (!opts?.skipEmit) {
              this.emitNow();
            }
            return details;
          } catch (err) {
            lastError =
              err instanceof Error && err.name === 'AbortError'
                ? 'Timeout mengambil list user room.'
                : (err as Error).message;
            break;
          } finally {
            clearTimeout(timer);
          }
          }
          if (shouldTryNextWireCandidate) {
            break;
          }
        }
        if (!shouldTryNextWireCandidate) {
          break;
        }
      }

      throw new Error(lastError);
    };

    const pending = runFetch().finally(() => {
      if (this.inFlightRoomUsers.get(dedupKey) === pending) {
        this.inFlightRoomUsers.delete(dedupKey);
      }
    });
    this.inFlightRoomUsers.set(dedupKey, pending);
    return pending;
  }

  private async sendJoinAttemptWait(
    acc: InternalAccount,
    roomIdRaw: string,
    expectedGen: number,
    timeoutMs: number
  ): Promise<boolean> {
    const roomId = roomIdRaw.trim();
    if (
      !roomId ||
      this.destroyed ||
      acc.phase !== 'ready' ||
      acc.joinGeneration !== expectedGen ||
      !Array.from(acc.desiredRooms).some((r) => this.roomsLooselyMatch(r, roomId))
    ) {
      return false;
    }
    if (acc.pendingJoin) {
      clearTimeout(acc.pendingJoin.timeoutTimer);
      acc.pendingJoin.resolve(false);
      acc.pendingJoin = null;
    }

    return await new Promise<boolean>((resolve) => {
      const timeoutTimer = setTimeout(() => {
        if (acc.pendingJoin && this.roomsLooselyMatch(acc.pendingJoin.roomId, roomId)) {
          acc.pendingJoin = null;
        }
        resolve(false);
      }, timeoutMs);

      acc.pendingJoin = { roomId, resolve, timeoutTimer };

      const bodyBytes = encodeRoomRefBody(roomId);
      try {
        this.sendAuthenticatedFrame({
          acc,
          opcode: MIGPY_OPCODES.OP_JOIN,
          bodyFieldNumber: 21,
          bodyBytes,
          reliable: true,
          roomId,
          frameType: 'OP_JOIN',
          logPayload: { roomId },
          forceRefreshRoutingToken: true,
        });
      } catch (err) {
        clearTimeout(timeoutTimer);
        acc.pendingJoin = null;
        acc.lastError = (err as Error).message;
        resolve(false);
      }
    });
  }

  /**
   * Join Room All Sockets (async): atomically applies UI config, leaves old rooms, refreshes expiring tokens,
   * fires OP_JOIN across all sockets with fresh routing tokens, and verifies missing sockets via REST.
   */
  public async joinRoomAll(
    roomIdRaw: string,
    configPatch?: Partial<VoteKickConfig>
  ): Promise<{ joined: number; totalReady: number }> {
    const roomId = roomIdRaw.trim();
    if (!roomId) throw new Error('Nama Room wajib diisi.');

    const readyTargets = this.getSortedReadyAccountsForFlood();
    const connectingTargets = Array.from(this.accounts.values()).filter(
      (a) =>
        !a.manualDisconnect &&
        Boolean(a.token) &&
        a.phase !== 'ready' &&
        a.phase !== 'disconnected' &&
        a.phase !== 'error'
    );

    this.duelVerifyEpoch += 1;
    if (this.duelPostRunVerifyTimer) {
      clearTimeout(this.duelPostRunVerifyTimer);
      this.duelPostRunVerifyTimer = null;
    }
    const prevRoomId = this.voteKickConfig.roomId.trim();
    const allTargets = [...readyTargets, ...connectingTargets];
    const hadOtherSocketRoom = this.hasAccountsInDifferentRoom(allTargets, roomId);
    const isSameRoom =
      !hadOtherSocketRoom &&
      Boolean(prevRoomId) &&
      this.roomsLooselyMatch(prevRoomId, roomId);
    this.rooms.clear();
    if (configPatch) {
      const nextPatch: Partial<VoteKickConfig> = {
        ...configPatch,
        roomId,
      };
      if (!isSameRoom) {
        nextPatch.targets = [];
      }
      this.updateVoteKickConfig(nextPatch);
    } else {
      this.voteKickConfig.roomId = roomId;
    }
    if (!isSameRoom) {
      this.cancelVoteKick = true;
      this.voteKickRunId += 1;
      this.voteKickConfig.targets = [];
      this.kickedTargets.clear();
      this.kickAttemptedByRoom.clear();
      this.targetAbsentSocketsByRoom.clear();
      this.clearAutoSuicideRetryTimers();
      this.activeEnemyVoteOnSquad.clear();
      this.lastAutoSuicideAtByRoomTarget.clear();
      this.autoSuicidedTargetsByRoom.clear();
      this.suicideVotedSocketsByRoomTarget.clear();
    }
    this.resetVoteTimerState(false);

    if (allTargets.length === 0) {
      this.emitNow();
      throw new Error('Belum ada akun dengan sesi UDP ready.');
    }

    const expectedGenByAcc = new Map<string, number>();
    const leaveCooldownUntil = Date.now() + 10_000;
    let sentAnyOldLeave = false;
    const expiringSessions: InternalAccount[] = [];
    const nowMs = Date.now();

    for (const acc of readyTargets) {
      if (acc.joinDelayTimer) {
        clearTimeout(acc.joinDelayTimer);
        acc.joinDelayTimer = null;
      }
      if (acc.leaveDelayTimer) {
        clearTimeout(acc.leaveDelayTimer);
        acc.leaveDelayTimer = null;
      }
      acc.joinGeneration += 1;
      expectedGenByAcc.set(acc.id, acc.joinGeneration);
      if (acc.pendingJoin) {
        clearTimeout(acc.pendingJoin.timeoutTimer);
        acc.pendingJoin.resolve(false);
        acc.pendingJoin = null;
      }
      if (this.leaveOldRoomsForSwitch(acc, roomId, leaveCooldownUntil)) {
        sentAnyOldLeave = true;
      }
      this.clearNonMatchingRooms(acc, roomId);
      acc.joinQueue = acc.joinQueue.filter((r) => !this.roomsLooselyMatch(r, roomId));
      for (const leftKey of Array.from(acc.leftCooldownUntilByRoom.keys())) {
        if (this.roomsLooselyMatch(leftKey, roomId)) acc.leftCooldownUntilByRoom.delete(leftKey);
      }
      acc.desiredRooms.add(roomId);
      if (acc.tokenExpiresAtMs !== null && nowMs >= acc.tokenExpiresAtMs - 30_000) {
        expiringSessions.push(acc);
      }
    }

    for (const acc of connectingTargets) {
      if (acc.leaveDelayTimer) {
        clearTimeout(acc.leaveDelayTimer);
        acc.leaveDelayTimer = null;
      }
      acc.joinGeneration += 1;
      expectedGenByAcc.set(acc.id, acc.joinGeneration);
      this.leaveOldRoomsForSwitch(acc, roomId, leaveCooldownUntil);
      this.clearNonMatchingRooms(acc, roomId);
      for (const leftKey of Array.from(acc.leftCooldownUntilByRoom.keys())) {
        if (this.roomsLooselyMatch(leftKey, roomId)) acc.leftCooldownUntilByRoom.delete(leftKey);
      }
      acc.desiredRooms.add(roomId);
      if (acc.tokenExpiresAtMs !== null && nowMs >= acc.tokenExpiresAtMs - 30_000) {
        expiringSessions.push(acc);
      }
    }

    this.emitNow();

    // Refresh any expired or near-expiry REST tokens/session headers before firing OP_JOIN
    if (expiringSessions.length > 0) {
      await Promise.all(
        expiringSessions.map((acc) => this.ensureAccountSessionFresh(acc).catch(() => false))
      );
    }
    // Brief settle so gateway finishes processing OP_LEAVE for old room before OP_JOIN new room
    if (sentAnyOldLeave) {
      await waitPreciseMs(60, () => this.destroyed);
    }

    const anyCancelled = () =>
      this.destroyed ||
      Array.from(expectedGenByAcc.entries()).every(([id, gen]) => {
        const acc = this.accounts.get(id);
        return !acc || acc.joinGeneration !== gen;
      });

    const isAccPresentInSet = (acc: InternalAccount, users: Set<string> | null): boolean => {
      if (!users) return false;
      if (users.has(acc.username.toLowerCase())) return true;
      const uid = (acc.userId || '').trim().toLowerCase();
      return Boolean(uid && users.has(uid));
    };
    const joinStartMs = Date.now();
    const joinCandidatesBase = this.buildRoomIdWireCandidates(roomId);
    const joinPaceMs = readyTargets.length > 1 ? 60 : 0;

    // Wave 1: Gently paced OP_JOIN across ready sockets so gateway does not drop/throttle 0ms bursts
    const joinTasks: Array<Promise<boolean>> = [];
    for (let i = 0; i < readyTargets.length; i++) {
      if (this.destroyed || anyCancelled()) break;
      const acc = readyTargets[i];
      const expectedGen = expectedGenByAcc.get(acc.id);
      if (expectedGen === undefined || acc.joinGeneration !== expectedGen) continue;

      const staggerMs = i * joinPaceMs;
      const task = (async () => {
        if (staggerMs > 0) {
          await waitPreciseMs(staggerMs, () => this.destroyed || acc.joinGeneration !== expectedGen);
        }
        let firstAttemptRoom = '';
        for (let attempt = 1; attempt <= 2; attempt++) {
          if (
            this.destroyed ||
            acc.joinGeneration !== expectedGen ||
            acc.phase !== 'ready' ||
            !Array.from(acc.desiredRooms).some((r) => this.roomsLooselyMatch(r, roomId))
          ) {
            return false;
          }
          if (this.findMatchingJoinedRoom(acc, roomId)) {
            return true;
          }
          const resolvedNow = this.resolveRoomIdFromActiveSockets(roomId);
          const attemptRoom =
            attempt === 1
              ? resolvedNow || joinCandidatesBase[0] || roomId
              : joinCandidatesBase.find((c) => c !== firstAttemptRoom && c !== resolvedNow) ||
                joinCandidatesBase.find((c) => c !== firstAttemptRoom) ||
                resolvedNow ||
                roomId;
          if (attempt === 1) firstAttemptRoom = attemptRoom;
          const ok = await this.sendJoinAttemptWait(
            acc,
            attemptRoom,
            expectedGen,
            attempt === 1 ? 2200 : 2600
          );
          if (ok || this.findMatchingJoinedRoom(acc, roomId)) return true;
          if (
            this.destroyed ||
            acc.joinGeneration !== expectedGen ||
            acc.phase !== 'ready' ||
            !Array.from(acc.desiredRooms).some((r) => this.roomsLooselyMatch(r, roomId))
          ) {
            return false;
          }
          if (attempt < 2) {
            const isRateErr =
              (acc.lastErrorAtMs ?? 0) >= joinStartMs &&
              /rate|too many|slow down|cooldown|429/i.test(acc.lastError || '');
            const retryWaitMs = isRateErr ? 700 + (i % 5) * 60 : 200 + (i % 5) * 40;
            await waitPreciseMs(retryWaitMs, () => this.destroyed || acc.joinGeneration !== expectedGen);
          }
        }
        return false;
      })();
      joinTasks.push(task);
    }

    await Promise.all(joinTasks);

    // Wave 2: Verify via REST & ALWAYS retry unconfirmed sockets (even if REST returned null/429/empty)
    let lastRestStatus = '';
    const missingAfterWave1 = readyTargets.filter(
      (acc) =>
        acc.joinGeneration === expectedGenByAcc.get(acc.id) &&
        acc.phase === 'ready' &&
        !this.findMatchingJoinedRoom(acc, roomId)
    );
    if (!anyCancelled() && missingAfterWave1.length > 0) {
      for (let pass = 0; pass < 2; pass++) {
        if (anyCancelled()) break;
        const verifyRoomId = this.resolveRoomIdFromActiveSockets(roomId);
        const verifyRes = await this.fetchRoomUsernamesSilentDetailed(verifyRoomId, undefined, roomId);
        lastRestStatus = verifyRes.status;
        const presentUsers = verifyRes.users;
        const canonicalVerifyRoom =
          verifyRes.roomId || this.resolveRoomIdFromActiveSockets(roomId) || verifyRoomId;
        if (canonicalVerifyRoom) {
          this.rememberCanonicalRoomId(roomId, canonicalVerifyRoom);
        }

        const currentReady = this.getSortedReadyAccountsForFlood().filter((acc) =>
          Array.from(acc.desiredRooms).some(
            (r) =>
              this.roomsLooselyMatch(r, canonicalVerifyRoom) || this.roomsLooselyMatch(r, roomId)
          )
        );
        if (presentUsers) {
          for (const acc of currentReady) {
            if (isAccPresentInSet(acc, presentUsers)) {
              this.recordAccountJoinedRoom(acc, canonicalVerifyRoom, {
                aliasRoomId: roomId,
                resolvePendingJoin: true,
              });
            }
          }
        }

        // Only retry sockets that are NOT confirmed by either UDP session state OR REST roster
        const missing = currentReady.filter(
          (acc) => !this.findMatchingJoinedRoom(acc, roomId) && !isAccPresentInSet(acc, presentUsers)
        );
        if (missing.length === 0) break;

        const retryCandidates = this.buildRoomIdWireCandidates(canonicalVerifyRoom || roomId, roomId);
        const retryRoom =
          pass === 0
            ? canonicalVerifyRoom || retryCandidates[0] || roomId
            : retryCandidates.find((c) => c !== canonicalVerifyRoom) ||
              joinCandidatesBase.find((c) => c !== canonicalVerifyRoom) ||
              canonicalVerifyRoom ||
              roomId;

        const retryTasks: Array<Promise<boolean>> = [];
        for (let i = 0; i < missing.length; i++) {
          if (anyCancelled()) break;
          const acc = missing[i];
          const gen = acc.joinGeneration;
          const staggerMs = i * 100;
          retryTasks.push(
            (async () => {
              if (staggerMs > 0) {
                await waitPreciseMs(staggerMs, () => this.destroyed || acc.joinGeneration !== gen);
              }
              if (this.findMatchingJoinedRoom(acc, roomId)) return true;
              return this.sendJoinAttemptWait(acc, retryRoom, gen, 2400);
            })()
          );
        }
        await Promise.all(retryTasks);
      }
      if (!anyCancelled()) {
        await waitPreciseMs(200, () => anyCancelled());
        const finalVerifyRoom = this.resolveRoomIdFromActiveSockets(roomId);
        const finalVerifyRes = await this.fetchRoomUsernamesSilentDetailed(finalVerifyRoom, undefined, roomId);
        lastRestStatus = finalVerifyRes.status || lastRestStatus;
        const finalUsers = finalVerifyRes.users;
        if (finalUsers) {
          const canonicalFinalRoom =
            finalVerifyRes.roomId || this.resolveRoomIdFromActiveSockets(roomId) || finalVerifyRoom;
          for (const acc of this.getSortedReadyAccountsForFlood()) {
            const wants = Array.from(acc.desiredRooms).some(
              (r) =>
                this.roomsLooselyMatch(r, canonicalFinalRoom) || this.roomsLooselyMatch(r, roomId)
            );
            if (wants && isAccPresentInSet(acc, finalUsers)) {
              this.recordAccountJoinedRoom(acc, canonicalFinalRoom, {
                aliasRoomId: roomId,
                resolvePendingJoin: true,
              });
            }
          }
        }
      }
    }

    const finalReady = this.getSortedReadyAccountsForFlood();
    let joined = 0;
    let freshJoinErr = '';
    let udpRepliedCount = 0;
    const rxCounts = new Map<string, number>();
    for (const acc of finalReady) {
      if ((acc.lastIncomingAtMs ?? 0) >= joinStartMs) {
        udpRepliedCount += 1;
      }
      const matchedJoined = this.findMatchingJoinedRoom(acc, roomId);
      if (matchedJoined) {
        joined += 1;
        if (
          !acc.activeRoom ||
          acc.activeRoom !== matchedJoined ||
          !acc.cachedRoutingToken ||
          !this.roomsLooselyMatch(acc.cachedRoutingToken.roomId, matchedJoined)
        ) {
          acc.activeRoom = matchedJoined;
          if (acc.udpSessionId && acc.sessionKey && acc.sessionKey.length > 0) {
            this.getOrCreateRoutingToken(acc, matchedJoined, true);
          }
        }
      } else {
        if (!freshJoinErr && (acc.lastErrorAtMs ?? 0) >= joinStartMs && acc.lastError) {
          freshJoinErr = acc.lastError.trim();
        }
        if ((acc.lastRecvAtMs ?? 0) >= joinStartMs && acc.lastRecvLabel) {
          rxCounts.set(acc.lastRecvLabel, (rxCounts.get(acc.lastRecvLabel) ?? 0) + 1);
        }
      }
    }

    const rxSummary = Array.from(rxCounts.entries())
      .sort((a, b) => b[1] - a[1])
      .slice(0, 3)
      .map(([label, count]) => `${label}x${count}`)
      .join(',');

    const diagParts: string[] = [];
    if (lastRestStatus) diagParts.push(`REST:${lastRestStatus}`);
    if (finalReady.length > 0 && joined < finalReady.length) {
      diagParts.push(udpRepliedCount > 0 ? `UDP:${udpRepliedCount}/${finalReady.length}` : 'UDP:no_reply');
      if (rxSummary) diagParts.push(`RX:${rxSummary}`);
      if (freshJoinErr) diagParts.push(`ERR:${freshJoinErr.slice(0, 48)}`);
    }
    const diagSuffix = diagParts.length > 0 ? ` [${diagParts.join(' | ')}]` : '';

    if (!this.voteKickRun.running) {
      if (finalReady.length === 0 && connectingTargets.length > 0) {
        this.voteKickRun.lastResult = `Menghubungkan ${connectingTargets.length} socket, auto-enter room "${roomId}"...`;
      } else if (finalReady.length > 0 && joined === finalReady.length) {
        this.voteKickRun.lastResult = `Masuk room "${roomId}": ${joined}/${finalReady.length} socket siap.`;
      } else if (joined > 0) {
        this.voteKickRun.lastResult = `Masuk room "${roomId}": ${joined}/${finalReady.length} socket siap (${finalReady.length - joined} belum tercatat)${diagSuffix}.`;
      } else if (freshJoinErr) {
        this.voteKickRun.lastResult = `Gagal masuk room "${roomId}" (0/${finalReady.length}): ${freshJoinErr}${diagSuffix}`;
      } else {
        this.voteKickRun.lastResult = `Gagal konfirmasi masuk room "${roomId}" (0/${finalReady.length})${diagSuffix}.`;
      }
    }

    if (!this.destroyed) {
      if (joined > 0) {
        this.maybeAutoPingRoom(roomId, 3_000);
      }
      this.emitNow();
    }
    return { joined, totalReady: finalReady.length };
  }

  public joinRoom(roomIdRaw: string, accountId?: string): void {
    const roomId = roomIdRaw.trim();
    if (!roomId) throw new Error('Nama Room wajib diisi.');

    const cleanAccountId = accountId && accountId !== 'ALL' ? accountId : undefined;
    const isJoinAll = !cleanAccountId;
    const readyTargets = cleanAccountId
      ? [this.accounts.get(cleanAccountId)].filter((a): a is InternalAccount => Boolean(a))
      : this.getSortedReadyAccountsForFlood();

    const connectingTargets = isJoinAll
      ? Array.from(this.accounts.values()).filter(
          (a) =>
            !a.manualDisconnect &&
            Boolean(a.token) &&
            a.phase !== 'ready' &&
            a.phase !== 'disconnected' &&
            a.phase !== 'error'
        )
      : [];

    if (readyTargets.length === 0 && connectingTargets.length === 0) {
      throw new Error('Belum ada akun dengan sesi UDP ready.');
    }

    let isSameRoomForAll = true;
    if (isJoinAll) {
      this.duelVerifyEpoch += 1;
      if (this.duelPostRunVerifyTimer) {
        clearTimeout(this.duelPostRunVerifyTimer);
        this.duelPostRunVerifyTimer = null;
      }
      const prevRoomId = this.voteKickConfig.roomId.trim();
      const hadOtherSocketRoom = this.hasAccountsInDifferentRoom(
        [...readyTargets, ...connectingTargets],
        roomId
      );
      const isSameRoom =
        !hadOtherSocketRoom &&
        Boolean(prevRoomId) &&
        this.roomsLooselyMatch(prevRoomId, roomId);
      isSameRoomForAll = isSameRoom;
      this.rooms.clear();
      this.voteKickConfig.roomId = roomId;
      if (!isSameRoom) {
        this.cancelVoteKick = true;
        this.voteKickRunId += 1;
        this.voteKickConfig.targets = [];
        this.kickedTargets.clear();
        this.kickAttemptedByRoom.clear();
        this.targetAbsentSocketsByRoom.clear();
        this.clearAutoSuicideRetryTimers();
        this.activeEnemyVoteOnSquad.clear();
        this.lastAutoSuicideAtByRoomTarget.clear();
        this.autoSuicidedTargetsByRoom.clear();
        this.suicideVotedSocketsByRoomTarget.clear();
      }
      this.resetVoteTimerState(false);
    }

    const joinStaggerMs = 0;
    let dispatched = 0;

    readyTargets.forEach((acc, idx) => {
      if (acc.phase !== 'ready') return;
      if (acc.joinDelayTimer) {
        clearTimeout(acc.joinDelayTimer);
        acc.joinDelayTimer = null;
      }
      if (acc.leaveDelayTimer) {
        clearTimeout(acc.leaveDelayTimer);
        acc.leaveDelayTimer = null;
      }
      acc.joinGeneration += 1;
      if (acc.pendingJoin) {
        clearTimeout(acc.pendingJoin.timeoutTimer);
        acc.pendingJoin.resolve(false);
        acc.pendingJoin = null;
      }
      if (isJoinAll) {
        this.leaveOldRoomsForSwitch(acc, roomId, Date.now() + 10_000);
        this.clearNonMatchingRooms(acc, roomId);
      } else {
        this.clearPendingKickRetry(acc);
        this.invalidateRoutingToken(acc);
      }
      void this.ensureAccountSessionFresh(acc);
      acc.joinQueue = acc.joinQueue.filter((r) => !this.roomsLooselyMatch(r, roomId));
      for (const leftKey of Array.from(acc.leftCooldownUntilByRoom.keys())) {
        if (this.roomsLooselyMatch(leftKey, roomId)) acc.leftCooldownUntilByRoom.delete(leftKey);
      }
      acc.desiredRooms.add(roomId);
      const initialDelay = joinStaggerMs > 0 ? idx * joinStaggerMs : 0;
      this.enqueueJoinRoom(acc, roomId, initialDelay);
      dispatched += 1;
    });

    for (const acc of connectingTargets) {
      if (acc.leaveDelayTimer) {
        clearTimeout(acc.leaveDelayTimer);
        acc.leaveDelayTimer = null;
      }
      acc.joinGeneration += 1;
      if (isJoinAll) {
        this.leaveOldRoomsForSwitch(acc, roomId, Date.now() + 10_000);
        this.clearNonMatchingRooms(acc, roomId);
      } else {
        this.invalidateRoutingToken(acc);
      }
      void this.ensureAccountSessionFresh(acc);
      acc.leftCooldownUntilByRoom.delete(roomId.toLowerCase());
      acc.desiredRooms.add(roomId);
      dispatched += 1;
    }

    if (dispatched === 0) {
      throw new Error('Belum ada akun dengan sesi UDP ready.');
    }
    this.emitNow();
  }

  private enqueueJoinRoom(acc: InternalAccount, roomIdRaw: string, initialDelayMs = 0): void {
    const roomId = roomIdRaw.trim();
    if (!roomId) return;
    if (
      !acc.joinQueue.some((r) => this.roomsLooselyMatch(r, roomId)) &&
      !this.roomsLooselyMatch(acc.pendingJoin?.roomId || '', roomId)
    ) {
      acc.joinQueue.push(roomId);
    }
    if (initialDelayMs > 0) {
      if (acc.joinDelayTimer) {
        clearTimeout(acc.joinDelayTimer);
      }
      const gen = acc.joinGeneration;
      acc.joinDelayTimer = setTimeout(() => {
        acc.joinDelayTimer = null;
        if (this.destroyed || acc.phase !== 'ready' || acc.joinGeneration !== gen) return;
        void this.processJoinQueue(acc);
      }, initialDelayMs);
      return;
    }
    void this.processJoinQueue(acc);
  }

  private async processJoinQueue(acc: InternalAccount): Promise<void> {
    if (acc.pendingJoin || acc.joinQueue.length === 0 || acc.phase !== 'ready') return;
    const nextRoom = acc.joinQueue.shift()!;
    const myGen = acc.joinGeneration;
    const maxAttempts = 3;

    const wireCandidates = this.buildRoomIdWireCandidates(nextRoom);
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      if (
        this.destroyed ||
        acc.phase !== 'ready' ||
        acc.joinGeneration !== myGen ||
        !Array.from(acc.desiredRooms).some((r) => this.roomsLooselyMatch(r, nextRoom))
      ) {
        return;
      }

      const resolvedNow = this.resolveRoomIdFromActiveSockets(nextRoom);
      const wireRoom =
        attempt === 1
          ? resolvedNow || wireCandidates[0] || nextRoom
          : wireCandidates[(attempt - 1) % Math.max(1, wireCandidates.length)] ||
            resolvedNow ||
            nextRoom;
      const attemptTimeoutMs =
        attempt < maxAttempts ? Math.min(this.config.joinTimeoutMs, 3000) : this.config.joinTimeoutMs;

      const ok = await new Promise<boolean>((resolve) => {
        const timeoutTimer = setTimeout(() => {
          if (acc.pendingJoin && this.roomsLooselyMatch(acc.pendingJoin.roomId, wireRoom)) {
            acc.pendingJoin = null;
            if (attempt >= maxAttempts) {
              acc.lastError = `Join room "${nextRoom}" timeout (${Math.round(attemptTimeoutMs / 1000)}s).`;
              acc.lastErrorCode = 'JOIN_TIMEOUT';
              this.emitNow();
            }
          }
          resolve(false);
        }, attemptTimeoutMs);

        acc.pendingJoin = { roomId: wireRoom, resolve, timeoutTimer };

        const bodyBytes = encodeRoomRefBody(wireRoom);
        try {
          this.sendAuthenticatedFrame({
            acc,
            opcode: MIGPY_OPCODES.OP_JOIN,
            bodyFieldNumber: 21,
            bodyBytes,
            reliable: true,
            roomId: wireRoom,
            frameType: 'OP_JOIN',
            logPayload: { roomId: wireRoom, attempt },
            forceRefreshRoutingToken: true,
          });
        } catch (err) {
          clearTimeout(timeoutTimer);
          acc.pendingJoin = null;
          acc.lastError = (err as Error).message;
          resolve(false);
        }
      });

      if (ok) {
        break;
      }
      if (attempt >= maxAttempts && !this.destroyed && acc.phase === 'ready') {
        const present = await this.fetchRoomUsernamesSilent(wireRoom, acc);
        const canonicalNow = this.resolveRoomIdFromActiveSockets(nextRoom) || wireRoom;
        if (present?.has(acc.username.toLowerCase())) {
          this.recordAccountJoinedRoom(acc, canonicalNow, {
            aliasRoomId: nextRoom,
            resolvePendingJoin: true,
            requireNotOnCooldown: true,
          });
          this.emitNow();
          break;
        }
      }
      if (
        attempt < maxAttempts &&
        !this.destroyed &&
        acc.phase === 'ready' &&
        acc.joinGeneration === myGen &&
        Array.from(acc.desiredRooms).some((r) => this.roomsLooselyMatch(r, nextRoom))
      ) {
        await sleep(750 * attempt + Math.floor(Math.random() * 400));
      }
    }

    if (acc.joinQueue.length > 0 && acc.phase === 'ready' && acc.joinGeneration === myGen) {
      void this.processJoinQueue(acc);
    }
  }

  private extractRoomUsersArray(body: Record<string, unknown>): unknown[] | null {
    const rawData = body.data;
    if (Array.isArray(rawData)) return rawData;
    if (rawData && typeof rawData === 'object') {
      const dataRec = rawData as Record<string, unknown>;
      if (Array.isArray(dataRec.users)) return dataRec.users;
      if (Array.isArray(dataRec.members)) return dataRec.members;
      if (Array.isArray(dataRec.participants)) return dataRec.participants;
      const roomObj = dataRec.room;
      if (roomObj && typeof roomObj === 'object' && !Array.isArray(roomObj)) {
        const roomRec = roomObj as Record<string, unknown>;
        if (Array.isArray(roomRec.users)) return roomRec.users;
        if (Array.isArray(roomRec.members)) return roomRec.members;
        if (Array.isArray(roomRec.participants)) return roomRec.participants;
      }
    }
    if (Array.isArray(body.users)) return body.users;
    if (Array.isArray(body.members)) return body.members;
    if (Array.isArray(body.participants)) return body.participants;
    return null;
  }

  private extractRoomUserName(raw: unknown): string {
    if (typeof raw === 'string') return raw.trim();
    if (!raw || typeof raw !== 'object') return '';
    const rec = raw as Record<string, unknown>;
    const candidates = [
      rec.username,
      rec.userName,
      rec.user_name,
      rec.name,
      rec.nick,
      rec.userId,
      rec.user_id,
      rec.id,
    ];
    for (const c of candidates) {
      if (typeof c === 'string' && c.trim()) return c.trim();
      if (typeof c === 'number' && Number.isFinite(c)) return String(c);
    }
    return '';
  }

  private async fetchRoomUsernamesSilent(
    roomId: string,
    extraAuthAcc?: InternalAccount | null
  ): Promise<Set<string> | null> {
    const res = await this.fetchRoomUsernamesSilentDetailed(roomId, extraAuthAcc);
    return res.users;
  }

  private async fetchRoomUsernamesSilentDetailed(
    roomId: string,
    extraAuthAcc?: InternalAccount | null,
    aliasRoomId?: string
  ): Promise<{ users: Set<string> | null; status: string; roomId?: string }> {
    const cleanRoom = this.resolveRoomIdFromActiveSockets(roomId);
    if (!cleanRoom) return { users: null, status: 'empty_room' };
    const tokenAccounts: InternalAccount[] = [];
    if (extraAuthAcc?.token) {
      tokenAccounts.push(extraAuthAcc);
    }
    if (this.guardAccount?.token && this.guardAccount !== extraAuthAcc) {
      tokenAccounts.push(this.guardAccount);
    }
    for (const a of this.accounts.values()) {
      if (a.token && a !== extraAuthAcc) {
        tokenAccounts.push(a);
      }
    }
    if (tokenAccounts.length === 0) return { users: null, status: 'no_token' };

    const wireCandidates = this.buildRoomIdWireCandidates(cleanRoom, aliasRoomId || roomId);
    const maxTries = Math.min(5, tokenAccounts.length);
    let lastStatus = 'unknown';
    let bestEmptyResult: { users: Set<string>; status: string; roomId?: string } | null = null;

    for (let candIdx = 0; candIdx < wireCandidates.length; candIdx++) {
      const wireRoomId = wireCandidates[candIdx];
      const url = `${this.config.restBaseUrl}/v1/rooms/${encodeURIComponent(wireRoomId)}/users`;
      let shouldTryNextWireCandidate = false;
      for (let idx = 0; idx < maxTries; idx++) {
        const authAcc = tokenAccounts[idx];
        if (!authAcc?.token) continue;
        let retriedAuth = false;
        let retriedRateLimit = false;
        while (true) {
          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(), 4000);
          try {
            const res = await fetch(url, {
              method: 'GET',
              headers: buildRestAuthHeaders({
                token: authAcc.token,
                tokenType: authAcc.tokenType,
                cookies: authAcc.loginCookies,
                loginHeaders: authAcc.loginHeaders,
                hasJsonBody: false,
              }),
              signal: controller.signal,
            });
            lastStatus = String(res.status);
            if (res.status === 429) {
              clearTimeout(timer);
              await sleep(500);
              if (!retriedRateLimit) {
                retriedRateLimit = true;
                continue;
              }
              break;
            }
            if ((res.status === 401 || res.status === 403) && !retriedAuth) {
              retriedAuth = true;
              clearTimeout(timer);
              const ok = await this.ensureAccountSessionFresh(authAcc, { force: true });
              if (ok && authAcc.token) continue;
            }
            if (res.status === 404 || res.status === 400) {
              shouldTryNextWireCandidate = true;
              break;
            }
            if (!res.ok) break;
            const body = (await res.json()) as Record<string, unknown>;
            const bodyDataObj =
              body.data && typeof body.data === 'object' && !Array.isArray(body.data)
                ? (body.data as Record<string, unknown>)
                : undefined;
            this.mergeRestSessionState(authAcc, res.headers, bodyDataObj);
            const { roomId: serverRoomId } = this.extractCanonicalRoomIdFromRest(body, wireRoomId);
            this.rememberCanonicalRoomId(roomId, serverRoomId);
            if (wireRoomId !== roomId) {
              this.rememberCanonicalRoomId(wireRoomId, serverRoomId);
            }
            const rawUsers = this.extractRoomUsersArray(body);
            if (!rawUsers) {
              lastStatus = '200:format';
              break;
            }
            const set = new Set<string>();
            for (const u of rawUsers) {
              const uname = this.extractRoomUserName(u).toLowerCase();
              if (uname) set.add(uname);
            }
            if (set.size > 0) {
              return { users: set, status: `200:${set.size}`, roomId: serverRoomId };
            }
            bestEmptyResult = { users: set, status: '200:0', roomId: serverRoomId };
            if (candIdx < wireCandidates.length - 1) {
              shouldTryNextWireCandidate = true;
              break;
            }
            return bestEmptyResult;
          } catch (err) {
            lastStatus = err instanceof Error && err.name === 'AbortError' ? 'timeout' : 'net_err';
            break;
          } finally {
            clearTimeout(timer);
          }
        }
        if (shouldTryNextWireCandidate) break;
      }
      if (!shouldTryNextWireCandidate) {
        break;
      }
    }
    if (bestEmptyResult) return bestEmptyResult;
    return { users: null, status: lastStatus };
  }

  private collectRoomsToLeaveForAccount(acc: InternalAccount, fallbackRoomId: string): string[] {
    const roomsToLeave = new Map<string, string>();
    const pushRoom = (r?: string | null) => {
      const clean = r?.trim();
      if (clean && !roomsToLeave.has(clean.toLowerCase())) {
        roomsToLeave.set(clean.toLowerCase(), clean);
      }
    };
    // Prioritaskan nama room persis dari state server (OP_ROOM_STATE) sebelum input UI
    for (const r of acc.joinedRooms) pushRoom(r);
    pushRoom(acc.activeRoom);
    pushRoom(acc.pendingJoin?.roomId);
    for (const r of acc.desiredRooms) pushRoom(r);
    for (const r of acc.joinQueue) pushRoom(r);
    const fallbackLower = fallbackRoomId.trim();
    for (const roomKey of this.rooms.keys()) {
      if (!fallbackLower || this.roomsLooselyMatch(roomKey, fallbackLower)) {
        pushRoom(roomKey);
      }
    }
    pushRoom(fallbackLower || fallbackRoomId);
    return Array.from(roomsToLeave.values());
  }

  /**
   * Leave Room All Sockets (async): paced OP_LEAVE across all sockets + REST verification retry for stragglers
   */
  public async leaveRoomAll(roomIdRaw: string): Promise<{ remaining: number; totalReady: number }> {
    const roomId = roomIdRaw.trim();
    const roomLower = roomId.toLowerCase();
    // Immediately abort any running KickAll and cancel queued retry timers before leave work
    this.cancelVoteKick = true;
    this.voteKickRunId += 1;
    this.voteKickRun.running = false;
    const targets = Array.from(this.accounts.values());
    for (const acc of targets) {
      this.clearPendingKickRetry(acc);
    }

    if (targets.length === 0) {
      const hadDuelState =
        this.rooms.size > 0 ||
        this.voteKickConfig.targets.length > 0 ||
        this.kickedTargets.size > 0 ||
        this.voteKickRun.running ||
        this.voteKickRun.sent > 0;
      if (hadDuelState) {
        this.resetDuelState({ clearAllRooms: true, roomIdLower: roomLower });
        this.scheduleFastEmit(0);
        return { remaining: 0, totalReady: 0 };
      }
      throw new Error('Belum ada akun yang terdaftar atau aktif.');
    }

    const sortedTargets = [...targets].sort(
      (a, b) => (a.slotIndex ?? 999) - (b.slotIndex ?? 999) || a.username.localeCompare(b.username)
    );

    const expectedGenByAcc = new Map<string, number>();
    const roomListByAcc = new Map<string, string[]>();
    const verifyRoomsMap = new Map<string, string>();
    const cooldownUntil = Date.now() + 10_000;

    for (const acc of sortedTargets) {
      if (acc.joinDelayTimer) {
        clearTimeout(acc.joinDelayTimer);
        acc.joinDelayTimer = null;
      }
      if (acc.leaveDelayTimer) {
        clearTimeout(acc.leaveDelayTimer);
        acc.leaveDelayTimer = null;
      }
      acc.joinGeneration += 1;
      expectedGenByAcc.set(acc.id, acc.joinGeneration);

      const roomList = this.collectRoomsToLeaveForAccount(acc, roomId);
      roomListByAcc.set(acc.id, roomList);
      for (const r of roomList) {
        acc.leftCooldownUntilByRoom.set(r.toLowerCase(), cooldownUntil);
        if (!verifyRoomsMap.has(r.toLowerCase())) {
          verifyRoomsMap.set(r.toLowerCase(), r);
        }
      }

      if (acc.pendingJoin) {
        clearTimeout(acc.pendingJoin.timeoutTimer);
        acc.pendingJoin.resolve(false);
        acc.pendingJoin = null;
      }
      acc.joinedRooms.clear();
      acc.desiredRooms.clear();
      acc.joinQueue = [];
      acc.activeRoom = null;
      this.invalidateRoutingToken(acc);
    }

    if (this.floodRun.running) {
      this.abortPendingFloodRuns();
      this.floodRun.statusText = roomId
        ? `Semua socket leave ${roomId} (${this.floodRun.sentCount} terkirim).`
        : `Semua socket leave room (${this.floodRun.sentCount} terkirim).`;
    }
    this.resetDuelState({ clearAllRooms: true, roomIdLower: roomLower });
    this.voteKickRun.lastResult = 'Dihentikan oleh LEAVE ALL.';
    const summaryRoom = roomId || Array.from(verifyRoomsMap.values())[0] || 'room';
    this.addRoomEvent({
      roomId: summaryRoom,
      action: 'left',
      username: `${sortedTargets.length} socket`,
      text: `LEAVE ALL: ${sortedTargets.length} socket keluar dari room ${summaryRoom}.`,
      receivedBy: 'system',
    });

    const sendSingleLeave = (acc: InternalAccount, targetRoom: string): boolean => {
      const expectedGen = expectedGenByAcc.get(acc.id);
      if (
        this.destroyed ||
        expectedGen === undefined ||
        acc.joinGeneration !== expectedGen ||
        acc.phase !== 'ready' ||
        !acc.udpSocket ||
        !acc.udpSessionId ||
        !acc.sessionKey
      ) {
        return false;
      }
      try {
        const leaveBody = encodeRoomRefBody(targetRoom);
        this.sendAuthenticatedFrame({
          acc,
          opcode: MIGPY_OPCODES.OP_LEAVE,
          bodyFieldNumber: 21,
          bodyBytes: leaveBody,
          reliable: true,
          roomId: targetRoom,
          frameType: 'OP_LEAVE',
          skipLog: true,
        });
        return true;
      } catch {
        return false;
      }
    };

    const anyCancelled = () =>
      this.destroyed ||
      sortedTargets.every((acc) => acc.joinGeneration !== expectedGenByAcc.get(acc.id));

    const initialReadyTargets = sortedTargets.filter(
      (acc) => acc.phase === 'ready' && acc.udpSocket && acc.udpSessionId && acc.sessionKey
    );

    // Wave 1: Lightweight burst OP_LEAVE across ready sockets (no heavy 75ms per-socket blocking)
    let leavesSent = 0;
    const leavePaceMs = initialReadyTargets.length > 10 ? 10 : 0;
    for (let i = 0; i < initialReadyTargets.length; i++) {
      if (this.destroyed || anyCancelled()) break;
      const acc = initialReadyTargets[i];
      if (acc.joinGeneration !== expectedGenByAcc.get(acc.id)) continue;
      const roomList = roomListByAcc.get(acc.id) ?? [];
      for (const targetRoom of roomList) {
        if (sendSingleLeave(acc, targetRoom)) leavesSent += 1;
      }
      if (leavePaceMs > 0 && i < initialReadyTargets.length - 1) {
        await sleep(leavePaceMs);
      }
    }

    this.addLog({
      direction: 'send',
      accountId: 'leave-all',
      username: `${initialReadyTargets.length} socket`,
      channel: 'UDP',
      opcode: MIGPY_OPCODES.OP_LEAVE,
      frameType: 'OP_LEAVE_ALL',
      payload: { roomId: summaryRoom, sockets: initialReadyTargets.length, sent: leavesSent },
    });

    // Wave 2: Non-blocking background straggler check so LEAVE ALL returns immediately
    const verifyRooms = (roomId ? [verifyRoomsMap.get(roomLower) || roomId] : Array.from(verifyRoomsMap.values())).slice(0, 2);
    if (verifyRooms.length > 0 && initialReadyTargets.length > 0 && !anyCancelled()) {
      void (async () => {
        await sleep(400);
        for (let pass = 0; pass < 2; pass++) {
          if (anyCancelled()) break;
          let retriedAny = false;
          for (const vRoom of verifyRooms) {
            if (anyCancelled()) break;
            const presentUsers = await this.fetchRoomUsernamesSilent(vRoom);
            if (!presentUsers || anyCancelled()) continue;
            const stragglers = Array.from(this.accounts.values()).filter(
              (acc) =>
                acc.joinGeneration === expectedGenByAcc.get(acc.id) &&
                acc.phase === 'ready' &&
                Boolean(acc.udpSocket) &&
                presentUsers.has(acc.username.toLowerCase())
            );
            if (stragglers.length === 0) continue;
            retriedAny = true;
            for (const straggler of stragglers) {
              if (anyCancelled()) break;
              sendSingleLeave(straggler, vRoom);
            }
          }
          if (!retriedAny) break;
          if (pass < 1 && !anyCancelled()) {
            await sleep(450);
          }
        }
      })().catch(() => {
        // ignore background verify error
      });
    }

    if (!this.destroyed) {
      this.scheduleFastEmit(0);
    }
    return { remaining: 0, totalReady: this.getSortedReadyAccountsForFlood().length };
  }

  /**
   * Leave Room via OP_LEAVE (Opcode 6, Field 21 RoomRef, reliable=true)
   */
  public leaveRoom(roomIdRaw: string, accountId?: string, suppressEmit = false): void {
    const roomId = roomIdRaw.trim();
    if (!roomId && accountId && accountId !== 'ALL') {
      throw new Error('Nama Room wajib diisi.');
    }
    const roomLower = roomId.toLowerCase();

    const cleanAccountId = accountId && accountId !== 'ALL' ? accountId : undefined;
    const isLeaveAll = !cleanAccountId;
    const targets = cleanAccountId
      ? [this.accounts.get(cleanAccountId)].filter((a): a is InternalAccount => Boolean(a))
      : Array.from(this.accounts.values());

    if (targets.length === 0) {
      if (isLeaveAll) {
        const hadDuelState =
          this.rooms.size > 0 ||
          this.voteKickConfig.targets.length > 0 ||
          this.kickedTargets.size > 0 ||
          this.voteKickRun.running ||
          this.voteKickRun.sent > 0;
        if (hadDuelState) {
          this.resetDuelState({ clearAllRooms: true, roomIdLower: roomLower });
          if (!suppressEmit) this.scheduleFastEmit(0);
          return;
        }
      }
      throw new Error('Belum ada akun yang terdaftar atau aktif.');
    }

    const sortedTargets = isLeaveAll
      ? [...targets].sort(
          (a, b) => (a.slotIndex ?? 999) - (b.slotIndex ?? 999) || a.username.localeCompare(b.username)
        )
      : targets;
    const leaveStaggerMs = 0;
    let readyLeaveIdx = 0;

    if (isLeaveAll) {
      this.cancelVoteKick = true;
      this.voteKickRunId += 1;
    }
    for (const acc of sortedTargets) {
      this.clearPendingKickRetry(acc);
      if (isLeaveAll) {
        if (acc.joinDelayTimer) {
          clearTimeout(acc.joinDelayTimer);
          acc.joinDelayTimer = null;
        }
        if (acc.leaveDelayTimer) {
          clearTimeout(acc.leaveDelayTimer);
          acc.leaveDelayTimer = null;
        }
        acc.joinGeneration += 1;
        const myGen = acc.joinGeneration;
        const roomList = this.collectRoomsToLeaveForAccount(acc, roomId);
        const cooldownUntil = Date.now() + 5000;
        for (const r of roomList) {
          acc.leftCooldownUntilByRoom.set(r.toLowerCase(), cooldownUntil);
        }

        if (acc.phase === 'ready' && acc.udpSocket && acc.udpSessionId && acc.sessionKey) {
          const delayMs = readyLeaveIdx * leaveStaggerMs;
          readyLeaveIdx += 1;
          const dispatchLeave = () => {
            if (
              this.destroyed ||
              acc.joinGeneration !== myGen ||
              acc.phase !== 'ready' ||
              !acc.udpSocket ||
              !acc.udpSessionId ||
              !acc.sessionKey
            ) {
              return;
            }
            for (const targetRoom of roomList) {
              try {
                const leaveBody = encodeRoomRefBody(targetRoom);
                this.sendAuthenticatedFrame({
                  acc,
                  opcode: MIGPY_OPCODES.OP_LEAVE,
                  bodyFieldNumber: 21,
                  bodyBytes: leaveBody,
                  reliable: true,
                  roomId: targetRoom,
                  frameType: 'OP_LEAVE',
                  logPayload: { roomId: targetRoom },
                });
              } catch {
                // ignore individual socket leave error
              }
            }
          };

          if (delayMs > 0) {
            acc.leaveDelayTimer = setTimeout(() => {
              acc.leaveDelayTimer = null;
              dispatchLeave();
            }, delayMs);
          } else {
            dispatchLeave();
          }
        }

        if (acc.pendingJoin) {
          clearTimeout(acc.pendingJoin.timeoutTimer);
          acc.pendingJoin.resolve(false);
          acc.pendingJoin = null;
        }
        acc.joinedRooms.clear();
        acc.desiredRooms.clear();
        acc.joinQueue = [];
        acc.activeRoom = null;
        this.invalidateRoutingToken(acc);
      } else {
        acc.leftCooldownUntilByRoom.set(roomLower, Date.now() + 3000);
        if (acc.phase === 'ready' && acc.udpSocket && acc.udpSessionId && acc.sessionKey) {
          const leaveBody = encodeRoomRefBody(roomId);
          this.sendAuthenticatedFrame({
            acc,
            opcode: MIGPY_OPCODES.OP_LEAVE,
            bodyFieldNumber: 21,
            bodyBytes: leaveBody,
            reliable: true,
            roomId,
            frameType: 'OP_LEAVE',
            logPayload: { roomId },
          });
        }
        if (acc.pendingJoin && this.roomsLooselyMatch(acc.pendingJoin.roomId, roomId)) {
          clearTimeout(acc.pendingJoin.timeoutTimer);
          acc.pendingJoin.resolve(false);
          acc.pendingJoin = null;
        }
        for (const r of Array.from(acc.joinedRooms)) {
          if (this.roomsLooselyMatch(r, roomId)) acc.joinedRooms.delete(r);
        }
        for (const r of Array.from(acc.desiredRooms)) {
          if (this.roomsLooselyMatch(r, roomId)) acc.desiredRooms.delete(r);
        }
        acc.joinQueue = acc.joinQueue.filter((r) => !this.roomsLooselyMatch(r, roomId));
        if (acc.activeRoom && this.roomsLooselyMatch(acc.activeRoom, roomId)) {
          acc.activeRoom = Array.from(acc.joinedRooms)[0] ?? null;
          this.invalidateRoutingToken(acc);
        }
        this.addRoomEvent({
          roomId,
          action: 'left',
          username: acc.username,
          text: `${acc.username} keluar dari room ${roomId}.`,
          receivedBy: acc.username,
        });
      }
    }

    if (isLeaveAll) {
      if (!suppressEmit && this.floodRun.running) {
        this.abortPendingFloodRuns();
        this.floodRun.statusText = roomId
          ? `Semua socket leave ${roomId} (${this.floodRun.sentCount} terkirim).`
          : `Semua socket leave room (${this.floodRun.sentCount} terkirim).`;
      }
      if (!suppressEmit) {
        const eventRoom = roomId || 'room';
        this.addRoomEvent({
          roomId: eventRoom,
          action: 'left',
          username: `${sortedTargets.length} socket`,
          text: `LEAVE ALL: ${sortedTargets.length} socket keluar dari room ${eventRoom}.`,
          receivedBy: 'system',
        });
      }
      this.resetDuelState({ clearAllRooms: !suppressEmit, roomIdLower: roomLower });
    }
    if (!suppressEmit) {
      this.scheduleFastEmit(0);
    }
  }

  /**
   * Send Room Message (OP_ROOM_MESSAGE / Opcode 7, Field 22) or '/' Kick / Slash Command
   */
  public sendRoomMessage(params: {
    accountId: string;
    roomId: string;
    content: string;
    suppressEmit?: boolean;
  }): { kind: 'text' | 'slash_command'; sentCount: number } {
    const roomId = params.roomId.trim();
    if (!roomId) throw new Error('Nama Room wajib diisi.');
    const text = params.content.trim();
    if (!text) throw new Error('Isi pesan tidak boleh kosong.');

    const targets =
      params.accountId === 'ALL'
        ? this.getSortedReadyAccountsForFlood()
        : [this.accounts.get(params.accountId)].filter((a): a is InternalAccount => Boolean(a));

    if (targets.length === 0) {
      throw new Error('Belum ada socket UDP yang siap.');
    }

    if (text.startsWith('/')) {
      const rawCmd = text.slice(1).trim();
      const firstSpace = rawCmd.search(/\s+/);
      const command = (firstSpace === -1 ? rawCmd : rawCmd.slice(0, firstSpace)).toLowerCase();
      const args = firstSpace === -1 ? '' : rawCmd.slice(firstSpace).trim();
      let sentCount = 0;
      for (const acc of targets) {
        try {
          if (command === 'kick' && args) {
            this.sendKickCommand({ accountId: acc.id, roomId, target: args });
          } else {
            this.sendSlashCommand({ accountId: acc.id, roomId, command, args });
          }
          sentCount += 1;
        } catch {
          if (params.accountId !== 'ALL') throw new Error(`Socket ${acc.username} gagal mengirim perintah.`);
        }
      }
      return { kind: 'slash_command', sentCount };
    }

    let sentCount = 0;
    for (const acc of targets) {
      const effectiveRoomId = this.resolveCanonicalJoinedRoom(acc, roomId);
      const bodyBytes = encodeRoomMessageBody(effectiveRoomId, text);
      try {
        this.sendAuthenticatedFrame({
          acc,
          opcode: MIGPY_OPCODES.OP_ROOM_MESSAGE,
          bodyFieldNumber: 22,
          bodyBytes,
          reliable: true,
          roomId: effectiveRoomId,
          frameType: 'OP_ROOM_MESSAGE',
          logPayload: { roomId: effectiveRoomId, content: text },
        });
        acc.messagesSent += 1;
        sentCount += 1;
        this.addRoomEvent({
          roomId: effectiveRoomId,
          action: 'message',
          username: acc.username,
          text,
          receivedBy: acc.username,
        });
      } catch (err) {
        if (params.accountId !== 'ALL') throw err;
      }
    }
    if (params.suppressEmit) {
      this.scheduleEmit();
    } else {
      this.emitNow();
    }
    return { kind: 'text', sentCount };
  }

  /**
   * Send Room Message / Slash Command across ALL ready sockets with gateway-safe pacing
   * so >10 sockets all deliver reliably without UDP burst drops.
   */
  public async sendRoomMessageAll(params: {
    roomId: string;
    content: string;
  }): Promise<{
    kind: 'text' | 'slash_command';
    sentCount: number;
    failedCount: number;
    totalReady: number;
  }> {
    const roomId = params.roomId.trim();
    if (!roomId) throw new Error('Nama Room wajib diisi.');
    const text = params.content.trim();
    if (!text) throw new Error('Isi pesan tidak boleh kosong.');

    const targets = this.getSortedReadyAccountsForFlood();
    if (targets.length === 0) {
      throw new Error('Belum ada socket UDP yang siap.');
    }

    const paceMs = targets.length > 10 ? 35 : targets.length > 1 ? 15 : 0;
    let sentCount = 0;
    let failedCount = 0;

    if (text.startsWith('/')) {
      const rawCmd = text.slice(1).trim();
      const firstSpace = rawCmd.search(/\s+/);
      const command = (firstSpace === -1 ? rawCmd : rawCmd.slice(0, firstSpace)).toLowerCase();
      const args = firstSpace === -1 ? '' : rawCmd.slice(firstSpace).trim();

      for (let i = 0; i < targets.length; i++) {
        if (this.destroyed) break;
        const acc = targets[i];
        try {
          if (acc.phase === 'ready' && acc.udpSocket && acc.udpSessionId && acc.sessionKey) {
            if (command === 'kick' && args) {
              this.sendKickCommand({ accountId: acc.id, roomId, target: args });
            } else {
              this.sendSlashCommand({ accountId: acc.id, roomId, command, args });
            }
            sentCount += 1;
          } else {
            failedCount += 1;
          }
        } catch {
          failedCount += 1;
        }
        if (paceMs > 0 && i < targets.length - 1 && !this.destroyed) {
          await waitPreciseMs(paceMs, () => this.destroyed);
        }
      }
      if (!this.destroyed) this.emitNow();
      return { kind: 'slash_command', sentCount, failedCount, totalReady: targets.length };
    }

    const bodyBytes = encodeRoomMessageBody(roomId, text);
    for (let i = 0; i < targets.length; i++) {
      if (this.destroyed) break;
      const acc = targets[i];
      try {
        if (acc.phase === 'ready' && acc.udpSocket && acc.udpSessionId && acc.sessionKey) {
          this.sendAuthenticatedFrame({
            acc,
            opcode: MIGPY_OPCODES.OP_ROOM_MESSAGE,
            bodyFieldNumber: 22,
            bodyBytes,
            reliable: true,
            roomId,
            frameType: 'OP_ROOM_MESSAGE',
            logPayload: { roomId, content: text },
          });
          acc.messagesSent += 1;
          sentCount += 1;
          this.addRoomEvent({
            roomId,
            action: 'message',
            username: acc.username,
            text,
            receivedBy: acc.username,
          });
        } else {
          failedCount += 1;
        }
      } catch {
        failedCount += 1;
      }
      if (paceMs > 0 && i < targets.length - 1 && !this.destroyed) {
        await waitPreciseMs(paceMs, () => this.destroyed);
      }
    }

    if (!this.destroyed) {
      this.emitNow();
    }
    return { kind: 'text', sentCount, failedCount, totalReady: targets.length };
  }

  /**
   * Kick Command (OP_KICK / Opcode 15, Field 20 KickCommand)
   */
  public sendKickCommand(params: {
    accountId: string;
    roomId: string;
    target: string;
    reason?: string;
    skipRetry?: boolean;
    skipLog?: boolean;
    skipEmit?: boolean;
    preResolvedRoomId?: string;
    preEncodedBody?: Buffer;
    timestampSec?: number;
    nowMs?: number;
    accountRef?: InternalAccount;
    onSendError?: (err: Error) => void;
  }): void {
    const acc = params.accountRef ?? this.accounts.get(params.accountId);
    if (
      !acc ||
      acc.phase !== 'ready' ||
      !acc.udpSocket ||
      !acc.udpSessionId ||
      !acc.sessionKey ||
      acc.sessionKey.length === 0
    ) {
      throw new Error('Socket akun belum siap.');
    }
    const requestedRoom = params.roomId.trim();
    if (!requestedRoom) throw new Error('Nama Room wajib diisi.');
    const roomId =
      params.preResolvedRoomId || this.resolveCanonicalJoinedRoom(acc, requestedRoom);
    const target = params.target.trim();
    if (!target || (!params.preEncodedBody && this.isTargetKicked(target))) {
      return;
    }
    if (acc.lastKickRoomId && acc.lastKickRoomId !== roomId) {
      this.invalidateRoutingToken(acc);
    }
    acc.lastKickRoomId = roomId;
    this.recordKickAttempt(acc, roomId, target);
    if (requestedRoom !== roomId && requestedRoom.toLowerCase() !== roomId.toLowerCase()) {
      this.recordKickAttempt(acc, requestedRoom, target);
    }
    const kickBody =
      params.preEncodedBody ??
      encodeKickCommandBody({
        roomId,
        initiator: acc.userId || acc.username,
        target,
      });
    const { packet, seq } = this.sendAuthenticatedFrame({
      acc,
      opcode: MIGPY_OPCODES.OP_KICK,
      bodyFieldNumber: 20,
      bodyBytes: kickBody,
      reliable: true,
      roomId,
      frameType: 'OP_KICK',
      logPayload: params.skipLog ? undefined : { roomId, target },
      skipLog: params.skipLog,
      timestampSec: params.timestampSec,
      nowMs: params.nowMs,
      onSendError: params.onSendError,
    });
    if (!params.skipRetry) {
      this.clearPendingKickRetry(acc);
      acc.pendingKickSeq = seq;
      acc.pendingKickRunId = this.voteKickRun.running ? this.voteKickRunId : null;
      const expectedSessionId = acc.udpSessionId;
      const expectedRunId = acc.pendingKickRunId;
      const effectiveRetryRtt = acc.rttAvgMs ?? acc.latencyMs ?? 120;
      const effectiveRetryJitter = acc.jitterMs ?? 0;
      const retryDelayMs = Math.max(
        150,
        Math.min(450, Math.round(effectiveRetryRtt * 2 + effectiveRetryJitter))
      );
      acc.pendingKickRetryTimer = setTimeout(() => {
        acc.pendingKickRetryTimer = null;
        if (
          this.destroyed ||
          acc.phase !== 'ready' ||
          !acc.udpSocket ||
          acc.udpSessionId !== expectedSessionId ||
          acc.pendingKickSeq !== seq ||
          (acc.activeRoom && !this.roomsLooselyMatch(acc.activeRoom, roomId)) ||
          this.isTargetKicked(target) ||
          (expectedRunId !== null && (this.cancelVoteKick || this.voteKickRunId !== expectedRunId))
        ) {
          return;
        }
        acc.pendingKickSeq = null;
        acc.pendingKickRunId = null;
        try {
          this.sendDatagram(acc, packet, MIGPY_OPCODES.OP_KICK, 'OP_KICK (retry)', {
            roomId,
            target,
            seq,
          });
        } catch {
          // ignore retry send error
        }
      }, retryDelayMs);
    }
    acc.kicksSent += 1;
    if (!params.skipEmit) {
      if (this.voteKickRun.running) {
        this.scheduleFastEmit(120);
      } else {
        this.scheduleEmit();
      }
    }
  }

  public sendSlashCommand(params: {
    accountId: string;
    roomId: string;
    command: string;
    args: string;
    target?: string;
  }): void {
    const acc = this.accounts.get(params.accountId);
    if (!acc || acc.phase !== 'ready') {
      throw new Error('Socket akun belum siap.');
    }
    const cleanCommand = params.command.trim().replace(/^\//, '').toLowerCase();
    const requestedRoom = params.roomId.trim();
    if (!requestedRoom) throw new Error('Nama Room wajib diisi.');
    const roomId = this.resolveCanonicalJoinedRoom(acc, requestedRoom);
    const cleanArgs = params.args.trim();
    if (cleanCommand === 'kick') {
      const kickTarget = (params.target || cleanArgs).trim();
      if (!kickTarget || this.isTargetKicked(kickTarget)) {
        return;
      }
      this.sendKickCommand({
        accountId: acc.id,
        roomId: requestedRoom,
        target: kickTarget,
        preResolvedRoomId: roomId,
      });
      this.emitNow();
      return;
    }
    const encoded = encodeSlashCommandProtobuf({
      roomId,
      command: cleanCommand,
      args: cleanArgs,
      target: params.target?.trim() || undefined,
    });
    this.sendAuthenticatedFrame({
      acc,
      opcode: MIGPY_OPCODES.OP_SLASH_COMMAND,
      bodyFieldNumber: 20,
      bodyBytes: encoded,
      reliable: true,
      roomId,
      frameType: `/${cleanCommand}`,
      logPayload: { roomId, command: cleanCommand, args: cleanArgs },
    });
    this.emitNow();
  }

  public isTargetKicked(username: string): boolean {
    const clean = username.trim().toLowerCase();
    return clean.length > 0 && this.kickedTargets.has(clean);
  }

  private isAccountInRoom(acc: InternalAccount, roomId?: string): boolean {
    const cleanRoom = (roomId || '').trim();
    if (!cleanRoom) {
      return acc.joinedRooms.size > 0 || Boolean(acc.activeRoom);
    }
    return Boolean(this.findMatchingJoinedRoom(acc, cleanRoom));
  }

  private recordTargetAbsentInRoom(
    acc: InternalAccount,
    targetRaw: string,
    roomId?: string,
    opts?: { explicitNamed?: boolean }
  ): boolean {
    if (acc === this.guardAccount || acc.phase !== 'ready') return false;
    const cleanTarget = targetRaw.trim();
    if (!cleanTarget) return false;
    const targetRoom = (roomId || acc.activeRoom || this.voteKickConfig.roomId).trim();
    if (!targetRoom) return false;

    const roomKey = this.normalizeRoomKey(targetRoom).replace(/[\s-]+/g, '-');
    const targetKey = cleanTarget.toLowerCase();
    const cacheKey = `${roomKey}:${targetKey}`;
    let set = this.targetAbsentSocketsByRoom.get(cacheKey);
    if (!set) {
      set = new Set<string>();
      this.targetAbsentSocketsByRoom.set(cacheKey, set);
    }
    set.add(acc.id);

    const activeCount = this.getActiveKickAccountsForRoom(targetRoom).length;
    const threshold =
      activeCount <= 1 ? 1 : activeCount === 2 ? 2 : Math.max(2, Math.ceil(activeCount * 0.6));
    if (set.size >= threshold) {
      // Absence/not-in-room is not proof of a confirmed kick; do not falsely mark kickedTargets.
      return false;
    }
    return false;
  }

  private handlePotentialKickTargetLeft(usernameRaw: string, roomId?: string): boolean {
    const clean = usernameRaw.trim();
    if (!clean) return false;
    const lower = clean.toLowerCase();
    if (this.guardAccount && this.guardAccount.username.toLowerCase() === lower) {
      return false;
    }
    const isOwnTroop = Array.from(this.accounts.values()).some(
      (acc) => acc.username.toLowerCase() === lower
    );
    if (isOwnTroop) {
      this.clearActiveEnemyVoteTarget(lower, roomId);
      return false;
    }
    // Voluntary leave is not a confirmed kick; do not mark target as kicked.
    return false;
  }

  public markTargetKicked(
    usernameRaw: string,
    roomId?: string,
    opts?: { confirmed?: boolean; allowDuelMark?: boolean }
  ): boolean {
    const clean = usernameRaw.trim();
    if (!clean) return false;
    const lower = clean.toLowerCase();
    if (this.guardAccount && this.guardAccount.username.toLowerCase() === lower) {
      return false;
    }

    const isOwnTroop = Array.from(this.accounts.values()).some(
      (acc) => acc.username.toLowerCase() === lower
    );

    const confirmed = opts?.confirmed ?? true;
    // Only confirmed server kick events may mark a target as kicked.
    if (!confirmed) {
      return false;
    }
    const guardTargetMatch = this.guardTargets.find((t) => t.toLowerCase() === lower);
    const guardRoomLower = (
      this.guardAccount?.activeRoom ||
      Array.from(this.guardAccount?.joinedRooms ?? [])[0] ||
      this.guardRoomId ||
      ''
    )
      .trim()
      .toLowerCase();
    const duelRoomLower = this.voteKickConfig.roomId.trim().toLowerCase();
    const incomingRoomLower = (roomId || '').trim().toLowerCase();
    const isGenericIncomingRoom =
      !incomingRoomLower ||
      incomingRoomLower === 'unknown' ||
      incomingRoomLower === 'system' ||
      incomingRoomLower === 'room';
    const roomMatchesGuard =
      isGenericIncomingRoom ||
      !guardRoomLower ||
      this.roomsLooselyMatch(incomingRoomLower, guardRoomLower);
    const roomMatchesDuelDirect =
      isGenericIncomingRoom ||
      !duelRoomLower ||
      this.roomsLooselyMatch(incomingRoomLower, duelRoomLower);
    const roomMatchesDuel =
      roomMatchesDuelDirect ||
      (!isGenericIncomingRoom &&
        Boolean(duelRoomLower) &&
        Array.from(this.rooms.values()).some(
          (r) =>
            (this.roomsLooselyMatch(r.roomId, incomingRoomLower) ||
              (Boolean(r.roomName) && this.roomsLooselyMatch(r.roomName, incomingRoomLower))) &&
            (this.roomsLooselyMatch(r.roomId, duelRoomLower) ||
              (Boolean(r.roomName) && this.roomsLooselyMatch(r.roomName, duelRoomLower)))
        ));

    let movedToGuardFilter = false;
    if (confirmed && roomMatchesGuard) {
      this.guardForceKickEnteredUsers.delete(lower);
    }
    if (confirmed && this.guardAccount && roomMatchesGuard && guardTargetMatch) {
      const filterName = guardTargetMatch;
      this.guardListEpoch += 1;
      this.guardTargets = this.guardTargets.filter((t) => t.toLowerCase() !== lower);
      this.guardRoomUsers = this.guardRoomUsers.filter((u) => u.username.toLowerCase() !== lower);
      if (!this.guardFilters.some((f) => f.toLowerCase() === lower)) {
        this.guardFilters = [...this.guardFilters, filterName];
      }
      this.guardKickAttemptedAtByUser.delete(lower);
      movedToGuardFilter = true;
      this.addLog({
        direction: 'recv',
        accountId: 'guard',
        username: this.guardAccount?.username || 'guard',
        channel: 'APP_FRAME',
        frameType: 'GUARD_KICKED_TO_FILTER',
        payload: {
          username: filterName,
          roomId: roomId || this.guardRoomId,
        },
      });
    }

    let isNew = false;
    let removedFromVoteTargets = false;
    if (isOwnTroop) {
      if (confirmed) {
        this.clearActiveEnemyVoteTarget(lower, roomId);
      }
    } else if (roomMatchesDuel || movedToGuardFilter) {
      const configuredCanonical =
        this.voteKickConfig.targets.find((t) => t.trim().toLowerCase() === lower) ||
        guardTargetMatch;
      const canonical = configuredCanonical || this.kickedTargets.get(lower) || clean;
      isNew = !this.kickedTargets.has(lower);
      this.kickedTargets.set(lower, canonical);
      const nextVoteTargets = this.voteKickConfig.targets.filter(
        (t) => t.trim().length > 0 && t.trim().toLowerCase() !== lower
      );
      if (nextVoteTargets.length !== this.voteKickConfig.targets.length) {
        this.voteKickConfig.targets = nextVoteTargets;
        removedFromVoteTargets = true;
      }
    }
    if (roomId) {
      const roomLowerKey = roomId.trim().toLowerCase();
      for (const [k, set] of this.kickAttemptedByRoom.entries()) {
        if (k === roomLowerKey || this.roomsLooselyMatch(k, roomId)) {
          set.delete(lower);
        }
      }
      for (const key of Array.from(this.targetAbsentSocketsByRoom.keys())) {
        if (!key.endsWith(`:${lower}`)) continue;
        const kRoom = key.slice(0, -(lower.length + 1));
        if (kRoom === roomLowerKey || this.roomsLooselyMatch(kRoom, roomId)) {
          this.targetAbsentSocketsByRoom.delete(key);
        }
      }
      if (!isOwnTroop) {
        for (const cachedRoom of this.rooms.values()) {
          if (
            this.roomsLooselyMatch(cachedRoom.roomId, roomId) ||
            (cachedRoom.roomName && this.roomsLooselyMatch(cachedRoom.roomName, roomId))
          ) {
            const nextUsers = cachedRoom.users.filter((u) => u.username.toLowerCase() !== lower);
            if (nextUsers.length !== cachedRoom.users.length) {
              cachedRoom.users = nextUsers;
            }
          }
        }
      }
    }

    if (movedToGuardFilter || removedFromVoteTargets) {
      this.emitNow();
    } else if (isNew) {
      this.scheduleFastEmit(16);
    }
    return isNew || movedToGuardFilter || removedFromVoteTargets;
  }

  public clearKickedTargets(username?: string): string[] {
    this.duelVerifyEpoch += 1;
    if (this.duelPostRunVerifyTimer) {
      clearTimeout(this.duelPostRunVerifyTimer);
      this.duelPostRunVerifyTimer = null;
    }
    if (typeof username === 'string' && username.trim()) {
      const lower = username.trim().toLowerCase();
      this.kickedTargets.delete(lower);
      for (const set of this.kickAttemptedByRoom.values()) {
        set.delete(lower);
      }
      for (const key of Array.from(this.targetAbsentSocketsByRoom.keys())) {
        if (key.endsWith(`:${lower}`)) {
          this.targetAbsentSocketsByRoom.delete(key);
        }
      }
    } else {
      this.kickedTargets.clear();
      this.kickAttemptedByRoom.clear();
      this.targetAbsentSocketsByRoom.clear();
      this.clearAutoSuicideRetryTimers();
      this.activeEnemyVoteOnSquad.clear();
      this.lastAutoSuicideAtByRoomTarget.clear();
      this.autoSuicidedTargetsByRoom.clear();
      this.suicideVotedSocketsByRoomTarget.clear();
    }
    if (
      this.voteTimer.running &&
      this.voteTimer.triggeredKickAll &&
      !this.voteKickRun.running &&
      this.voteKickRun.lastResult?.startsWith('Auto KickAll gagal:')
    ) {
      this.voteTimer.triggeredKickAll = false;
      this.scheduleVoteTimerChecks();
    }
    this.emitNow();
    return Array.from(this.kickedTargets.values());
  }

  private clearKickedForReenteredUser(usernameRaw: string, roomId?: string): boolean {
    const clean = usernameRaw.trim();
    if (!clean) return false;
    const lower = clean.toLowerCase();
    const roomMatchesDuel =
      !roomId ||
      !this.voteKickConfig.roomId.trim() ||
      roomId.trim().toLowerCase() === 'unknown' ||
      roomId.trim().toLowerCase() === 'system' ||
      this.roomsLooselyMatch(roomId, this.voteKickConfig.roomId);
    if (!roomMatchesDuel) return false;

    let changed = false;
    if (this.kickedTargets.delete(lower)) {
      changed = true;
    }
    for (const [k, set] of this.kickAttemptedByRoom.entries()) {
      if (!roomId || this.roomsLooselyMatch(k, roomId)) {
        set.delete(lower);
      }
    }
    for (const key of Array.from(this.targetAbsentSocketsByRoom.keys())) {
      if (!key.endsWith(`:${lower}`)) continue;
      if (!roomId) {
        this.targetAbsentSocketsByRoom.delete(key);
        continue;
      }
      const kRoom = key.slice(0, -(lower.length + 1));
      if (this.roomsLooselyMatch(kRoom, roomId)) {
        this.targetAbsentSocketsByRoom.delete(key);
      }
    }
    const isOwnSquad = Boolean(this.isOwnSquadAccount(lower));
    if (isOwnSquad) {
      this.clearActiveEnemyVoteTarget(lower, roomId);
    }
    if (changed) {
      this.scheduleFastEmit(16);
    }
    return changed;
  }

  private getUnambiguousLastKickTarget(acc: InternalAccount): string | null {
    const remainingTargets = this.voteKickConfig.targets.filter((t) => !this.isTargetKicked(t));
    if (remainingTargets.length === 1) {
      return remainingTargets[0];
    }
    const now = Date.now();
    if (!acc.lastKickTarget || !acc.lastKickTargetAtMs || now - acc.lastKickTargetAtMs >= 15_000) {
      return null;
    }
    if (acc.lastKickTargetAmbiguousUntilMs && now < acc.lastKickTargetAmbiguousUntilMs) {
      return null;
    }
    return acc.lastKickTarget;
  }

  private extractAbsentTargetFromError(
    errText: string,
    roomId: string,
    acc: InternalAccount,
    explicitTarget?: string
  ): string | null {
    const clean = this.cleanNoticeText(errText);
    if (!clean) return null;
    if (this.isSenderNotInRoomMessage(clean)) {
      return null;
    }
    const isExplicitTargetAbsentCode =
      /KICK_TARGET_NOT_IN_ROOM|TARGET_NOT_IN_ROOM|TARGET_NOT_FOUND|MEMBER_NOT_IN_ROOM/i.test(
        clean
      );
    const knownFromText = this.extractKnownTargetFromText(clean, roomId);
    const isGenericNotInRoomWithKnownTarget =
      Boolean(knownFromText) &&
      /\b(USER_NOT_IN_ROOM|USER_NOT_FOUND|NOT_IN_ROOM|NOT_IN_CHANNEL)\b|not in (?:this |the )?(?:room|channel)|tidak berada di/i.test(
        clean
      );
    if (!isExplicitTargetAbsentCode && !isGenericNotInRoomWithKnownTarget) {
      return null;
    }
    const guardLower = this.guardAccount?.username.trim().toLowerCase() ?? '';
    const explicitClean =
      explicitTarget && explicitTarget.trim().toLowerCase() !== guardLower
        ? explicitTarget.trim()
        : '';
    return explicitClean || knownFromText || (isExplicitTargetAbsentCode ? this.getUnambiguousLastKickTarget(acc) : null);
  }

  private recordKickAttempt(acc: InternalAccount, roomId: string, target: string): void {
    const cleanTarget = target.trim();
    if (!cleanTarget) return;
    const now = Date.now();
    if (
      acc.lastKickTarget &&
      acc.lastKickTarget.toLowerCase() !== cleanTarget.toLowerCase() &&
      acc.lastKickTargetAtMs &&
      now - acc.lastKickTargetAtMs < 2500
    ) {
      acc.lastKickTargetAmbiguousUntilMs = now + 2500;
    }
    acc.lastKickTarget = cleanTarget;
    acc.lastKickTargetAtMs = now;
    const roomKey = roomId.trim().toLowerCase();
    if (!roomKey) return;
    let set = this.kickAttemptedByRoom.get(roomKey);
    if (!set) {
      set = new Set<string>();
      this.kickAttemptedByRoom.set(roomKey, set);
    }
    set.add(cleanTarget.toLowerCase());
  }

  private findKickedTargetMatch(candidate: string, roomId?: string): string | null {
    const clean = candidate.trim();
    if (!clean) return null;
    const lower = clean.toLowerCase();
    if (this.guardAccount && this.guardAccount.username.toLowerCase() === lower) {
      return null;
    }
    const fromGuardTargets = this.guardTargets.find((t) => t.trim().toLowerCase() === lower);
    if (fromGuardTargets) return fromGuardTargets;
    const fromTargets = this.voteKickConfig.targets.find((t) => t.trim().toLowerCase() === lower);
    if (fromTargets) return fromTargets;
    const fromGuardRoom = this.guardRoomUsers.find((u) => u.username.trim().toLowerCase() === lower);
    if (fromGuardRoom) return fromGuardRoom.username;
    if (roomId) {
      const room = Array.from(this.rooms.values()).find(
        (r) =>
          this.roomsLooselyMatch(r.roomId, roomId) ||
          (r.roomName && this.roomsLooselyMatch(r.roomName, roomId))
      );
      const fromRoom = room?.users.find((u) => u.username.trim().toLowerCase() === lower);
      if (fromRoom) return fromRoom.username;
    }
    return null;
  }

  private findMatchingConfiguredOrRoomUser(candidate: string, roomId?: string): string | null {
    const clean = candidate.trim();
    if (!clean) return null;
    const lower = clean.toLowerCase();
    const fromTargets = this.voteKickConfig.targets.find((t) => t.toLowerCase() === lower);
    if (fromTargets) return fromTargets;
    const fromGuardTargets = this.guardTargets.find((t) => t.toLowerCase() === lower);
    if (fromGuardTargets) return fromGuardTargets;
    const fromGuardRoom = this.guardRoomUsers.find((u) => u.username.toLowerCase() === lower);
    if (fromGuardRoom) return fromGuardRoom.username;
    if (roomId) {
      const room = Array.from(this.rooms.values()).find(
        (r) => r.roomId.toLowerCase() === roomId.trim().toLowerCase()
      );
      const fromRoom = room?.users.find((u) => u.username.toLowerCase() === lower);
      if (fromRoom) return fromRoom.username;
    }
    return null;
  }

  private extractKnownTargetFromText(
    text: string,
    roomId?: string,
    excludeGuardSelf = false
  ): string | null {
    const clean = this.cleanNoticeText(text);
    if (!clean) return null;
    const guardSelfLower = excludeGuardSelf
      ? this.guardAccount?.username.trim().toLowerCase() ?? ''
      : '';

    const priorityPool = new Map<string, string>();
    for (const t of this.guardTargets) {
      const cleanT = t.trim();
      const low = cleanT.toLowerCase();
      if (low && low !== guardSelfLower) priorityPool.set(low, cleanT);
    }
    for (const t of this.voteKickConfig.targets) {
      const cleanT = t.trim();
      const low = cleanT.toLowerCase();
      if (low && low !== guardSelfLower && !priorityPool.has(low)) {
        priorityPool.set(low, cleanT);
      }
    }

    const fallbackPool = new Map<string, string>();
    for (const u of this.guardRoomUsers) {
      const cleanU = u.username.trim();
      const low = cleanU.toLowerCase();
      if (low && low !== guardSelfLower && !priorityPool.has(low)) {
        fallbackPool.set(low, cleanU);
      }
    }
    if (roomId) {
      const room = Array.from(this.rooms.values()).find(
        (r) =>
          this.roomsLooselyMatch(r.roomId, roomId) ||
          (r.roomName && this.roomsLooselyMatch(r.roomName, roomId))
      );
      for (const u of room?.users ?? []) {
        const cleanU = u.username.trim();
        const low = cleanU.toLowerCase();
        if (low && low !== guardSelfLower && !priorityPool.has(low) && !fallbackPool.has(low)) {
          fallbackPool.set(low, cleanU);
        }
      }
    }

    const lowerText = clean.toLowerCase();
    const findInCandidates = (candidates: string[]): string | null => {
      const sorted = [...candidates].sort((a, b) => b.length - a.length);
      for (const name of sorted) {
        const lowerName = name.toLowerCase();
        let idx = lowerText.indexOf(lowerName);
        while (idx !== -1) {
          const before = idx === 0 ? ' ' : lowerText[idx - 1];
          const after =
            idx + lowerName.length >= lowerText.length ? ' ' : lowerText[idx + lowerName.length];
          const boundaryOk = !/[a-z0-9_.-]/i.test(before) && !/[a-z0-9_.-]/i.test(after);
          if (boundaryOk) return name;
          idx = lowerText.indexOf(lowerName, idx + 1);
        }
      }
      return null;
    };

    return (
      findInCandidates(Array.from(priorityPool.values())) ||
      findInCandidates(Array.from(fallbackPool.values()))
    );
  }

  private detectKickedFromResultPayload(
    acc: InternalAccount,
    jsonEv: Record<string, unknown> | null,
    strFields: string[],
    txt: string
  ): { confirmedKick: boolean; target: string | null } {
    const roomId = acc.activeRoom || this.voteKickConfig.roomId;
    if (jsonEv) {
      const data = (jsonEv.data && typeof jsonEv.data === 'object' ? jsonEv.data : {}) as Record<string, unknown>;
      const nestedVoteCandidate = [
        data.vote,
        data.kickVote,
        data.kick_vote,
        data.voteKick,
        data.vote_kick,
        data.activeVote,
        data.active_vote,
        jsonEv.vote,
        jsonEv.kickVote,
        jsonEv.kick_vote,
      ].find((v) => v && typeof v === 'object' && !Array.isArray(v));
      const nestedVote = (nestedVoteCandidate || {}) as Record<string, unknown>;
      const nestedPayload = (
        jsonEv.payload && typeof jsonEv.payload === 'object'
          ? jsonEv.payload
          : data.payload && typeof data.payload === 'object'
            ? data.payload
            : {}
      ) as Record<string, unknown>;
      const readStr = (obj: Record<string, unknown>, key: string): string => {
        const val = obj[key];
        return typeof val === 'string' && val.trim() ? val.trim() : '';
      };
      const readActorStr = (obj: Record<string, unknown>, key: string): string => {
        const val = obj[key];
        if (typeof val === 'string' && val.trim()) return val.trim();
        if (typeof val === 'number' && Number.isFinite(val)) return String(val);
        if (val && typeof val === 'object') {
          const rec = val as Record<string, unknown>;
          return (
            readStr(rec, 'username') ||
            readStr(rec, 'userId') ||
            readStr(rec, 'user_id') ||
            readStr(rec, 'name') ||
            ''
          );
        }
        return '';
      };
      const successFlag = data.success ?? jsonEv.success;
      const kickedFlag = data.kicked ?? nestedVote.kicked ?? jsonEv.kicked;
      const passedFlag = data.passed ?? nestedVote.passed ?? jsonEv.passed;
      const statusLower = (
        readStr(data, 'status') ||
        readStr(nestedVote, 'status') ||
        readStr(nestedPayload, 'status') ||
        readStr(jsonEv, 'status')
      ).toLowerCase();
      const resultLower = (
        readStr(data, 'result') ||
        readStr(nestedVote, 'result') ||
        readStr(jsonEv, 'result')
      ).toLowerCase();
      const actionLower = (readStr(data, 'action') || readStr(jsonEv, 'action')).toLowerCase();
      const errCode = typeof jsonEv.error === 'string' ? jsonEv.error : typeof data.error === 'string' ? data.error : '';
      const msgText = this.cleanNoticeText(
        String(
          readStr(data, 'message') ||
            readStr(data, 'text') ||
            readStr(data, 'body') ||
            readStr(data, 'content') ||
            readStr(data, 'msg') ||
            readStr(data, 'notice') ||
            readStr(data, 'detail') ||
            readStr(data, 'description') ||
            readStr(nestedVote, 'message') ||
            readStr(nestedVote, 'text') ||
            readStr(nestedPayload, 'message') ||
            readStr(nestedPayload, 'text') ||
            readStr(jsonEv, 'message') ||
            readStr(jsonEv, 'text') ||
            readStr(jsonEv, 'body') ||
            readStr(jsonEv, 'msg') ||
            readStr(jsonEv, 'notice') ||
            txt ||
            ''
        )
      );
      const isSenderNotInRoom = this.isSenderNotInRoomMessage(`${errCode} ${msgText}`);
      const explicitSpecificTarget =
        readActorStr(data, 'kickedUser') ||
        readActorStr(data, 'kicked_user') ||
        readActorStr(data, 'kickedUsername') ||
        readActorStr(data, 'kicked_username') ||
        readActorStr(data, 'victim') ||
        readActorStr(data, 'target') ||
        readActorStr(data, 'targetUser') ||
        readActorStr(data, 'target_user') ||
        readActorStr(data, 'targetUsername') ||
        readActorStr(data, 'target_username') ||
        readActorStr(data, 'targetName') ||
        readActorStr(data, 'target_name') ||
        readActorStr(nestedVote, 'kickedUser') ||
        readActorStr(nestedVote, 'kicked_user') ||
        readActorStr(nestedVote, 'target') ||
        readActorStr(nestedVote, 'targetUsername') ||
        readActorStr(nestedVote, 'target_username') ||
        readActorStr(nestedPayload, 'kickedUser') ||
        readActorStr(nestedPayload, 'kicked_user') ||
        readActorStr(nestedPayload, 'target') ||
        readActorStr(nestedPayload, 'targetUsername') ||
        readActorStr(nestedPayload, 'target_username') ||
        readActorStr(jsonEv, 'kickedUser') ||
        readActorStr(jsonEv, 'kicked_user') ||
        readActorStr(jsonEv, 'kickedUsername') ||
        readActorStr(jsonEv, 'kicked_username') ||
        readActorStr(jsonEv, 'victim') ||
        readActorStr(jsonEv, 'target') ||
        readActorStr(jsonEv, 'targetUser') ||
        readActorStr(jsonEv, 'target_user') ||
        readActorStr(jsonEv, 'targetUsername') ||
        readActorStr(jsonEv, 'target_username') ||
        '';
      const genericTarget =
        readActorStr(data, 'username') ||
        readActorStr(data, 'user') ||
        readActorStr(data, 'user_name') ||
        readActorStr(jsonEv, 'username') ||
        readActorStr(jsonEv, 'user') ||
        readActorStr(jsonEv, 'user_name') ||
        '';
      const explicitTarget = explicitSpecificTarget || genericTarget;
      const absentTarget =
        !isSenderNotInRoom && acc !== this.guardAccount
          ? this.extractAbsentTargetFromError(
              `${errCode} ${msgText}`.trim(),
              roomId,
              acc,
              explicitTarget
            )
          : null;
      const isNotInRoom = Boolean(absentTarget);
      const explicitPositive =
        kickedFlag === true ||
        passedFlag === true ||
        statusLower === 'kicked' ||
        statusLower === 'passed' ||
        resultLower === 'kicked' ||
        resultLower === 'passed' ||
        actionLower === 'kicked' ||
        actionLower === 'user_kicked' ||
        actionLower === 'member_kicked';
      const isRejectedOrVote =
        successFlag === false ||
        kickedFlag === false ||
        [
          'failed',
          'fail',
          'error',
          'rejected',
          'denied',
          'cancelled',
          'canceled',
          'expired',
          'not_in_room',
          'voting',
          'started',
          'pending',
        ].includes(statusLower) ||
        ['failed', 'fail', 'error', 'rejected', 'denied', 'cancelled', 'canceled', 'expired', 'not_in_room'].includes(
          resultLower
        ) ||
        (!explicitPositive && Boolean(this.parseVoteKickAnnouncement(msgText, roomId))) ||
        /\b(fail|failed|gagal|immune|expired|cancel|cancelled|canceled|batal|not\s+enough|kurang|denied|permission|forbidden|unauthorized|not\s+allowed|cannot|unable|cooldown|rate\s*limit|error|invalid|wait|voting|in\s*progress|started|dimulai|pending|reject|rejected|not\s+kicked|not\s+been\s+kicked|wasn'?t\s+kicked|hasn'?t\s+been\s+kicked|isn'?t\s+kicked|belum\s+terkick|belum\s+di[- ]?kick|tidak\s+di[- ]?kick)\b/i.test(
          msgText
        );
      const isPositiveConfirmed =
        !errCode &&
        !isNotInRoom &&
        !isRejectedOrVote &&
        (explicitPositive || this.isRoomKickedNotice(msgText));

      if (!isPositiveConfirmed && !(isNotInRoom && acc !== this.guardAccount)) {
        return { confirmedKick: false, target: null };
      }

      const guardLower = this.guardAccount?.username.trim().toLowerCase() ?? '';
      const cleanSpecific =
        explicitSpecificTarget && explicitSpecificTarget.toLowerCase() !== guardLower
          ? explicitSpecificTarget
          : '';
      const cleanGeneric =
        genericTarget && genericTarget.toLowerCase() !== guardLower ? genericTarget : '';
      const fromNotice = this.extractKickedTargetFromNotice(msgText, roomId) || '';
      const matched =
        cleanSpecific || fromNotice || cleanGeneric || absentTarget || '';
      if (matched) {
        if (isPositiveConfirmed) {
          this.markTargetKicked(matched, roomId, { confirmed: true });
        } else if (isNotInRoom) {
          this.recordTargetAbsentInRoom(acc, matched, roomId);
        }
      }
      return { confirmedKick: isPositiveConfirmed, target: isPositiveConfirmed ? (matched || null) : null };
    }

    const combined = this.cleanNoticeText([txt, ...strFields].join(' '));
    const isSenderNotInRoom = this.isSenderNotInRoomMessage(combined);
    const absentFromCombined =
      !isSenderNotInRoom && acc !== this.guardAccount
        ? this.extractAbsentTargetFromError(combined, roomId, acc)
        : null;
    const isNotInRoom =
      !isSenderNotInRoom &&
      (Boolean(absentFromCombined) || /KICK_TARGET_NOT_IN_ROOM|TARGET_NOT_IN_ROOM/i.test(combined));
    const isVoteAnnouncement = Boolean(this.parseVoteKickAnnouncement(combined, roomId));
    const isRejected =
      !isNotInRoom &&
      (isVoteAnnouncement ||
        /\b(fail|failed|gagal|immune|expired|cancel|cancelled|canceled|batal|not\s+enough|kurang|denied|permission|forbidden|unauthorized|not\s+allowed|cannot|unable|cooldown|rate\s*limit|error|invalid|wait|voting|in\s*progress|started|dimulai|pending|already\s+(?:voted|voting|in\s+progress|started|pending|running|active|exists|requested|called|open|opened)|reject|rejected|tolak|not\s+kicked|not\s+been\s+kicked|wasn'?t\s+kicked|hasn'?t\s+been\s+kicked|isn'?t\s+kicked|belum\s+terkick|belum\s+di[- ]?kick|tidak\s+di[- ]?kick)\b/i.test(
          combined
        ));
    if (isRejected) return { confirmedKick: false, target: null };

    const isConfirmedKick =
      !isNotInRoom &&
      (this.isRoomKickedNotice(combined) ||
        /\b(terkick|has\s+(?:already\s+)?been\s+booted|was(?:\s+already)?\s+booted|booted\s+from|booted\s+out|has\s+(?:already\s+)?been\s+kicked|was(?:\s+already)?\s+kicked|telah\s+dikeluarkan|berhasil\s+dikeluarkan|sudah\s+dikeluarkan|telah\s+di[- ]?kick|berhasil\s+di[- ]?kick|sudah\s+di[- ]?kick|kick_success|kick_confirmed)\b/i.test(
          combined
        ));
    if (!isConfirmedKick && !(isNotInRoom && acc !== this.guardAccount)) {
      return { confirmedKick: false, target: null };
    }

    // 1) First pass: parse explicit kicked subject from notice wording (strips "by <kicker>" / "from <room>")
    //    so a kicker who is also in the target list is never marked kicked instead of the victim.
    const fromNotice = this.extractKickedTargetFromNotice(combined, roomId);
    if (fromNotice) {
      if (isConfirmedKick) {
        this.markTargetKicked(fromNotice, roomId, { confirmed: true });
        return { confirmedKick: true, target: fromNotice };
      } else if (isNotInRoom) {
        this.recordTargetAbsentInRoom(acc, fromNotice, roomId);
        return { confirmedKick: false, target: null };
      }
    }

    // 2) Second pass: check configured Guard / VoteKick targets, skipping any actor named after by/oleh/from/dari
    const excludedActorsLower = new Set<string>();
    for (const m of combined.matchAll(/\b(?:by|oleh|from|dari)\s+["'`*]*[@]?([a-z0-9_.-]{2,32})(?:\[\d+\])?["'`*]*/gi)) {
      if (m[1]) excludedActorsLower.add(m[1].toLowerCase());
    }
    for (const s of strFields) {
      const low = s.trim().toLowerCase();
      if (!low || excludedActorsLower.has(low)) continue;
      const gMatch = this.guardTargets.find((t) => t.trim().toLowerCase() === low);
      if (gMatch && isConfirmedKick) {
        this.markTargetKicked(gMatch, roomId, { confirmed: true });
        return { confirmedKick: true, target: gMatch };
      }
      const vMatch = this.voteKickConfig.targets.find((t) => t.trim().toLowerCase() === low);
      if (vMatch) {
        if (isConfirmedKick) {
          this.markTargetKicked(vMatch, roomId, { confirmed: true });
          return { confirmedKick: true, target: vMatch };
        } else if (isNotInRoom) {
          this.recordTargetAbsentInRoom(acc, vMatch, roomId);
          return { confirmedKick: false, target: null };
        }
      }
    }

    // 3) Third pass: fallback exact room user match (excluding by/oleh/from/dari actors)
    for (const s of strFields) {
      const low = s.trim().toLowerCase();
      if (!low || excludedActorsLower.has(low)) continue;
      const exact = this.findKickedTargetMatch(s, roomId);
      if (exact) {
        if (isConfirmedKick && this.markTargetKicked(exact, roomId, { confirmed: true })) {
          return { confirmedKick: true, target: exact };
        }
        if (isNotInRoom && this.recordTargetAbsentInRoom(acc, exact, roomId)) {
          return { confirmedKick: false, target: null };
        }
      }
    }
    return { confirmedKick: isConfirmedKick, target: null };
  }

  public updateVoteKickConfig(patch: Partial<VoteKickConfig>): VoteKickConfig {
    if (typeof patch.roomId === 'string') {
      const nextRoom = patch.roomId.trim();
      const prevKey = this.voteKickConfig.roomId.trim()
        ? this.getSuicideRoomKey(this.voteKickConfig.roomId.trim())
        : '';
      const nextKey = nextRoom ? this.getSuicideRoomKey(nextRoom) : '';
      if (prevKey && nextKey && prevKey !== nextKey) {
        this.clearAutoSuicideRetryTimers();
        this.activeEnemyVoteOnSquad.clear();
        this.lastAutoSuicideAtByRoomTarget.clear();
        this.autoSuicidedTargetsByRoom.clear();
        this.suicideVotedSocketsByRoomTarget.clear();
        for (const acc of this.accounts.values()) {
          this.clearPendingKickRetry(acc);
          this.invalidateRoutingToken(acc);
        }
      }
      this.voteKickConfig.roomId = nextRoom;
    }
    if (typeof patch.timerKickAllMs === 'number' && Number.isFinite(patch.timerKickAllMs)) {
      this.voteKickConfig.timerKickAllMs = Math.max(0, Math.min(5000, Math.floor(patch.timerKickAllMs)));
    }
    if (typeof patch.kickLimitPerSec === 'number' && Number.isFinite(patch.kickLimitPerSec)) {
      this.voteKickConfig.kickLimitPerSec = Math.max(1, Math.min(500, Math.floor(patch.kickLimitPerSec)));
    }
    if (typeof patch.delaySocketMs === 'number' && Number.isFinite(patch.delaySocketMs)) {
      this.voteKickConfig.delaySocketMs = Math.max(0, Math.min(10_000, Math.round(patch.delaySocketMs * 10_000) / 10_000));
    }
    if (typeof patch.delayTargetMs === 'number' && Number.isFinite(patch.delayTargetMs)) {
      this.voteKickConfig.delayTargetMs = Math.max(0, Math.min(10_000, Math.round(patch.delayTargetMs * 10_000) / 10_000));
    }
    if (typeof patch.delayMs === 'number' && Number.isFinite(patch.delayMs)) {
      this.voteKickConfig.delayMs = 0;
    }
    if (typeof patch.loopCount === 'number' && Number.isFinite(patch.loopCount)) {
      this.voteKickConfig.loopCount = Math.max(1, Math.min(5000, Math.floor(patch.loopCount)));
    }
    if (typeof patch.autoKickLoop === 'boolean') {
      this.voteKickConfig.autoKickLoop = patch.autoKickLoop;
    }
    if (typeof patch.autoDelay === 'boolean') {
      this.voteKickConfig.autoDelay = patch.autoDelay;
    }
    if (patch.targetOrder === 'ascending' || patch.targetOrder === 'descending' || patch.targetOrder === 'random') {
      this.voteKickConfig.targetOrder = patch.targetOrder;
    }
    if (patch.kickMethod !== undefined) {
      this.voteKickConfig.kickMethod = 'burst';
    }
    if (Array.isArray(patch.targets)) {
      const seenTargets = new Set<string>();
      const cleanTargets: string[] = [];
      for (const rawTarget of patch.targets) {
        const trimmed = String(rawTarget).trim();
        const lower = trimmed.toLowerCase();
        if (!trimmed || seenTargets.has(lower) || this.kickedTargets.has(lower)) continue;
        seenTargets.add(lower);
        cleanTargets.push(trimmed);
        if (cleanTargets.length >= MAX_TARGET_LIST) break;
      }
      this.voteKickConfig.targets = cleanTargets;
    }
    if (Array.isArray(patch.whitelist)) {
      this.voteKickConfig.whitelist = Array.from(
        new Set(patch.whitelist.map((t) => String(t).trim()).filter(Boolean))
      );
    }
    if (typeof patch.suicideCount === 'number' && Number.isFinite(patch.suicideCount)) {
      this.voteKickConfig.suicideCount = Math.max(1, Math.min(10, Math.floor(patch.suicideCount)));
    }
    if (typeof patch.suicideEnabled === 'boolean') {
      this.voteKickConfig.suicideEnabled = patch.suicideEnabled;
      if (!patch.suicideEnabled) {
        this.clearAutoSuicideRetryTimers();
        this.activeEnemyVoteOnSquad.clear();
        this.lastAutoSuicideAtByRoomTarget.clear();
        this.autoSuicidedTargetsByRoom.clear();
        this.suicideVotedSocketsByRoomTarget.clear();
      } else {
        const cfgRoom = this.voteKickConfig.roomId.trim();
        const cfgRoomKey = cfgRoom ? this.getSuicideRoomKey(cfgRoom) : '';
        const detectedTimerTarget = (this.voteTimer.detectedTarget || '').trim();
        const detectedTimerRoom = (this.voteTimer.detectedRoomId || '').trim();
        if (
          this.voteTimer.running &&
          detectedTimerTarget &&
          this.isOwnSquadAccount(detectedTimerTarget) &&
          !this.isOwnSquadVoteInitiator(this.voteTimer.lastEventText || '') &&
          (!cfgRoom || !detectedTimerRoom || this.roomsLooselyMatch(detectedTimerRoom, cfgRoom))
        ) {
          this.tryAutoSuicideAssist(
            detectedTimerRoom || cfgRoom,
            detectedTimerTarget,
            Math.max(15_000, this.voteTimer.remainingMs)
          );
        }
        const nowMs = Date.now();
        for (const [lower, info] of this.activeEnemyVoteOnSquad.entries()) {
          if (nowMs >= info.expiresAtMs) {
            this.clearActiveEnemyVoteTarget(lower);
            continue;
          }
          const matchesCfgRoom =
            !cfgRoomKey ||
            !info.roomKey ||
            info.roomKey === cfgRoomKey ||
            Boolean(info.roomId && this.roomsLooselyMatch(info.roomId, cfgRoom));
          if (!matchesCfgRoom) continue;
          this.tryAutoSuicideAssist(
            info.roomId || cfgRoom || info.roomKey,
            info.username,
            Math.max(15_000, info.expiresAtMs - nowMs)
          );
        }
      }
    }
    if (this.voteTimer.running) {
      if (
        Array.isArray(patch.targets) &&
        this.voteKickConfig.targets.length > 0 &&
        this.voteTimer.triggeredKickAll &&
        !this.voteKickRun.running &&
        this.voteKickRun.lastResult &&
        (this.voteKickRun.lastResult.startsWith('Auto KickAll gagal:') ||
          this.voteKickRun.lastResult.startsWith('Auto KickAll dilewati:'))
      ) {
        this.voteTimer.triggeredKickAll = false;
      }
      this.scheduleVoteTimerChecks();
    }
    this.scheduleEmit();
    return { ...this.voteKickConfig };
  }

  private getVoteTimerSnapshot(nowMs = Date.now()): VoteTimerState {
    if (this.voteTimer.running && this.voteTimerDeadlinePerfMs !== null) {
      const liveRemaining = Math.max(0, Math.round(this.voteTimerDeadlinePerfMs - getPerfNow()));
      return {
        ...this.voteTimer,
        remainingMs: liveRemaining,
        serverDeadlineMs: nowMs + liveRemaining,
        updatedAtServerMs: nowMs,
      };
    }
    return {
      ...this.voteTimer,
      updatedAtServerMs: this.voteTimer.updatedAtServerMs || nowMs,
    };
  }

  private clearVoteTimerHandles(): void {
    this.voteTimerEpoch += 1;
    if (this.voteTimerTriggerTimer) {
      clearTimeout(this.voteTimerTriggerTimer);
      this.voteTimerTriggerTimer = null;
    }
    if (this.voteTimerEndTimer) {
      clearTimeout(this.voteTimerEndTimer);
      this.voteTimerEndTimer = null;
    }
  }

  private triggerAutoKickAllFromVoteTimer(
    remainingMs: number,
    thresholdMs: number,
    retryCount = 0
  ): void {
    if (this.destroyed || this.voteTimer.triggeredKickAll) return;
    if (this.voteKickRun.running) {
      if (this.voteTimer.running || retryCount < 40) {
        if (this.voteTimerTriggerTimer) {
          clearTimeout(this.voteTimerTriggerTimer);
          this.voteTimerTriggerTimer = null;
        }
        const myEpoch = this.voteTimerEpoch;
        this.voteTimerTriggerTimer = setTimeout(() => {
          this.voteTimerTriggerTimer = null;
          if (this.destroyed || this.voteTimerEpoch !== myEpoch || this.voteTimer.triggeredKickAll) {
            return;
          }
          const remNow =
            this.voteTimer.running && this.voteTimerDeadlinePerfMs !== null
              ? Math.max(0, Math.round(this.voteTimerDeadlinePerfMs - getPerfNow()))
              : 0;
          this.triggerAutoKickAllFromVoteTimer(
            remNow,
            Math.max(0, this.voteKickConfig.timerKickAllMs),
            this.voteTimer.running ? 0 : retryCount + 1
          );
        }, 50);
        return;
      }
      this.voteTimer.triggeredKickAll = true;
      this.voteKickRun.lastResult = 'Auto KickAll dilewati: proses KICK ALL sebelumnya masih berjalan.';
      this.scheduleFastEmit(16);
      return;
    }
    this.voteTimer.triggeredKickAll = true;
    this.voteTimer.remainingMs = remainingMs;
    this.voteTimer.updatedAtServerMs = Date.now();
    this.addLog({
      direction: 'system',
      accountId: 'TIMER',
      username: 'SERVER_TIMER',
      channel: 'SYSTEM',
      frameType: 'VOTE_TIMER_TRIGGER',
      payload: {
        remainingMs,
        thresholdMs,
        detectedLagMs: this.voteTimer.detectedLagMs,
        source: this.voteTimer.source,
      },
    });
    void this.runVoteKick(undefined, { skipStartDelay: true, skipWhenEmpty: true }).catch((err) => {
      this.voteKickRun.lastResult = `Auto KickAll gagal: ${(err as Error).message}`;
      this.scheduleFastEmit(16);
    });
    this.scheduleFastEmit(16);
  }

  private scheduleVoteTimerChecks(): void {
    this.clearVoteTimerHandles();
    if (this.destroyed || !this.voteTimer.running || this.voteTimerDeadlinePerfMs === null) {
      return;
    }
    const myEpoch = this.voteTimerEpoch;
    const deadlinePerfMs = this.voteTimerDeadlinePerfMs;
    const isServerVote = this.voteTimer.source === 'server_vote';
    const computeEffectiveThresholdMs = () => {
      const baseThreshold = Math.max(0, this.voteKickConfig.timerKickAllMs);
      if (!isServerVote) return { baseThreshold, leadMs: 0, effective: baseThreshold };
      const leadMs = this.getKickOneWayLeadMs(
        this.voteTimer.detectedRoomId || this.voteKickConfig.roomId
      );
      return { baseThreshold, leadMs, effective: baseThreshold + leadMs };
    };
    const initial = computeEffectiveThresholdMs();
    this.voteTimer.oneWayLeadMs = initial.leadMs;
    const remainingNow = Math.max(0, deadlinePerfMs - getPerfNow());

    if (!this.voteTimer.triggeredKickAll && remainingNow <= initial.effective) {
      this.triggerAutoKickAllFromVoteTimer(Math.round(remainingNow), initial.baseThreshold);
    } else if (!this.voteTimer.triggeredKickAll) {
      const triggerPerfMs = deadlinePerfMs - initial.effective;
      const waitMs = Math.max(0, triggerPerfMs - getPerfNow());
      if (isServerVote && waitMs > 200) {
        this.maybeAutoPingRoom(this.voteTimer.detectedRoomId || this.voteKickConfig.roomId, 3_000);
      }
      const coarseWaitMs = waitMs > 10 ? Math.floor(waitMs - 4) : 0;
      this.voteTimerTriggerTimer = setTimeout(() => {
        this.voteTimerTriggerTimer = null;
        if (this.destroyed || this.voteTimerEpoch !== myEpoch || !this.voteTimer.running) return;
        const finishCheck = () => {
          if (this.destroyed || this.voteTimerEpoch !== myEpoch || !this.voteTimer.running) return;
          const rem = Math.max(0, deadlinePerfMs - getPerfNow());
          const cur = computeEffectiveThresholdMs();
          this.voteTimer.oneWayLeadMs = cur.leadMs;
          const diffMs = rem - cur.effective;
          if (diffMs <= 0) {
            this.triggerAutoKickAllFromVoteTimer(Math.round(rem), cur.baseThreshold);
          } else if (diffMs <= 0.8) {
            // Single-shot sub-millisecond alignment only (strictly capped <= 0.8ms) so opening shot lands on time
            const targetPerf = deadlinePerfMs - cur.effective;
            const guardEnd = getPerfNow() + Math.min(0.8, diffMs);
            while (getPerfNow() < targetPerf && getPerfNow() < guardEnd) {
              // intentional sub-ms single-shot alignment
            }
            if (this.destroyed || this.voteTimerEpoch !== myEpoch || !this.voteTimer.running) return;
            const finalRem = Math.max(0, deadlinePerfMs - getPerfNow());
            this.triggerAutoKickAllFromVoteTimer(Math.round(finalRem), cur.baseThreshold);
          } else if (diffMs <= 2.5) {
            setImmediate(() => {
              if (this.destroyed || this.voteTimerEpoch !== myEpoch || !this.voteTimer.running) return;
              finishCheck();
            });
          } else {
            this.voteTimerTriggerTimer = setTimeout(
              finishCheck,
              Math.max(1, Math.min(3, Math.floor(diffMs - 1.5)))
            );
          }
        };
        finishCheck();
      }, coarseWaitMs);
    }

    const remainingForEnd = Math.max(0, deadlinePerfMs - getPerfNow());
    this.voteTimerEndTimer = setTimeout(() => {
      this.voteTimerEndTimer = null;
      if (this.destroyed || this.voteTimerEpoch !== myEpoch || !this.voteTimer.running) return;
      this.clearVoteTimerHandles();
      const thresholdAtEnd = Math.max(0, this.voteKickConfig.timerKickAllMs);
      this.voteTimerRunSeq += 1;
      this.voteTimer.runSeq = this.voteTimerRunSeq;
      this.voteTimer.running = false;
      this.voteTimer.awaitingReset = true;
      this.voteTimer.remainingMs = 0;
      this.voteTimer.serverDeadlineMs = null;
      this.voteTimer.updatedAtServerMs = Date.now();
      this.voteTimerDeadlinePerfMs = null;
      if (!this.voteTimer.triggeredKickAll) {
        this.triggerAutoKickAllFromVoteTimer(0, thresholdAtEnd);
        return;
      }
      this.emitNow();
    }, Math.ceil(remainingForEnd) + 1);
  }

  private startServerVoteTimer(params?: {
    durationMs?: number;
    lagMs?: number;
    oneWayLeadMs?: number;
    clockSkewMs?: number;
    source?: VoteTimerState['source'];
    roomId?: string | null;
    target?: string | null;
    eventText?: string | null;
    detectedAtPerfMs?: number;
    detectedAtWallMs?: number | null;
    packetTsMs?: number | null;
  }): VoteTimerState {
    const baseMs =
      typeof params?.durationMs === 'number' && Number.isFinite(params.durationMs)
        ? Math.max(0, Math.min(600_000, Math.floor(params.durationMs)))
        : 60_000;
    const lagMs =
      typeof params?.lagMs === 'number' && Number.isFinite(params.lagMs)
        ? Math.max(0, Math.min(baseMs, Math.round(params.lagMs)))
        : 0;
    const startPerf = params?.detectedAtPerfMs ?? getPerfNow();
    const adjustedRemainingMs = Math.max(0, baseMs - lagMs);
    const nowMs = Date.now();

    this.voteTimerRunSeq += 1;
    this.voteTimer = {
      runSeq: this.voteTimerRunSeq,
      awaitingReset: adjustedRemainingMs <= 0,
      running: adjustedRemainingMs > 0,
      initialMs: baseMs,
      remainingMs: adjustedRemainingMs,
      detectedLagMs: lagMs,
      oneWayLeadMs: params?.oneWayLeadMs ?? 0,
      clockSkewMs: params?.clockSkewMs ?? 0,
      serverDeadlineMs: adjustedRemainingMs > 0 ? nowMs + adjustedRemainingMs : null,
      updatedAtServerMs: nowMs,
      source: params?.source ?? 'manual',
      triggeredKickAll: false,
      detectedRoomId: params?.roomId ?? null,
      detectedTarget: params?.target ?? null,
      lastEventText: params?.eventText ?? null,
    };
    this.voteTimerDeadlinePerfMs = adjustedRemainingMs > 0 ? startPerf + adjustedRemainingMs : null;
    this.voteTimerDetectedWallMs =
      params?.source === 'server_vote' ? (params?.detectedAtWallMs ?? nowMs) : null;
    this.voteTimerPacketTsMs =
      params?.source === 'server_vote' ? (params?.packetTsMs ?? null) : null;

    if (adjustedRemainingMs > 0) {
      this.scheduleVoteTimerChecks();
    } else {
      this.clearVoteTimerHandles();
      const thresholdMs = Math.max(0, this.voteKickConfig.timerKickAllMs);
      this.triggerAutoKickAllFromVoteTimer(0, thresholdMs);
    }
    this.emitNow();
    return this.getVoteTimerSnapshot();
  }

  private resetVoteTimerState(emit: boolean): VoteTimerState {
    const alreadyReset =
      !this.voteTimer.running &&
      !this.voteTimer.awaitingReset &&
      !this.voteTimer.triggeredKickAll &&
      this.voteTimer.remainingMs === 60000 &&
      this.voteTimer.source === 'reset';
    this.clearVoteTimerHandles();
    this.kickSkipTargetUntilByAcc.clear();
    if (alreadyReset) {
      return this.getVoteTimerSnapshot();
    }
    this.lastDetectedVoteKey = '';
    this.lastDetectedVoteAtMs = 0;
    this.lastVoteRoomTargetKey = '';
    this.lastVoteStartedAtMs = 0;
    this.lastVoteInitialMs = 0;
    const nowMs = Date.now();
    this.voteTimerRunSeq += 1;
    this.voteTimer = {
      runSeq: this.voteTimerRunSeq,
      awaitingReset: false,
      running: false,
      initialMs: 60000,
      remainingMs: 60000,
      detectedLagMs: 0,
      serverDeadlineMs: null,
      updatedAtServerMs: nowMs,
      source: 'reset',
      triggeredKickAll: false,
      detectedRoomId: null,
      detectedTarget: null,
      lastEventText: null,
    };
    this.voteTimerDeadlinePerfMs = null;
    this.voteTimerDetectedWallMs = null;
    this.voteTimerPacketTsMs = null;
    if (emit) {
      this.scheduleFastEmit(0);
    }
    return this.getVoteTimerSnapshot();
  }

  public resetServerVoteTimer(): VoteTimerState {
    return this.resetVoteTimerState(true);
  }

  private releaseVoteTimerIfEnded(roomId?: string, endedTarget?: string | null): void {
    const endedTargetLower = (endedTarget || '').trim().toLowerCase();
    if (!this.voteTimer.running && !this.voteTimer.triggeredKickAll) {
      if (endedTargetLower) {
        this.clearActiveEnemyVoteTarget(endedTargetLower, roomId);
      }
      return;
    }
    const activeRoom = this.voteTimer.detectedRoomId || this.voteKickConfig.roomId;
    if (
      roomId &&
      activeRoom &&
      roomId.trim().toLowerCase() !== 'unknown' &&
      roomId.trim().toLowerCase() !== 'system' &&
      !this.roomsLooselyMatch(roomId, activeRoom)
    ) {
      return;
    }
    const activeTargetLower = (this.voteTimer.detectedTarget || '').trim().toLowerCase();
    if (endedTargetLower) {
      this.clearActiveEnemyVoteTarget(endedTargetLower, roomId);
    } else if (activeTargetLower && !this.voteKickRun.running) {
      // Do not clear active enemy vote on own squad from anonymous vote-end packets during Kick All
      this.clearActiveEnemyVoteTarget(activeTargetLower, roomId);
    }
    if (activeTargetLower && endedTargetLower && endedTargetLower !== activeTargetLower) {
      return;
    }
    const liveRemaining =
      this.voteTimer.running && this.voteTimerDeadlinePerfMs !== null
        ? Math.max(0, Math.round(this.voteTimerDeadlinePerfMs - getPerfNow()))
        : this.voteTimer.remainingMs;
    if (endedTargetLower) {
      const suffix = `|${endedTargetLower}`;
      for (const key of Array.from(this.kickSkipTargetUntilByAcc.keys())) {
        if (key.endsWith(suffix)) this.kickSkipTargetUntilByAcc.delete(key);
      }
    } else if (activeTargetLower) {
      const suffix = `|${activeTargetLower}`;
      for (const key of Array.from(this.kickSkipTargetUntilByAcc.keys())) {
        if (key.endsWith(suffix)) this.kickSkipTargetUntilByAcc.delete(key);
      }
    }
    this.clearVoteTimerHandles();
    this.lastDetectedVoteKey = '';
    this.lastDetectedVoteAtMs = 0;
    this.voteTimerDeadlinePerfMs = null;
    this.voteTimerRunSeq += 1;
    this.voteTimer.runSeq = this.voteTimerRunSeq;
    this.voteTimer.running = false;
    this.voteTimer.remainingMs = liveRemaining;
    this.voteTimer.triggeredKickAll = false;
    this.voteTimer.serverDeadlineMs = null;
    this.voteTimer.updatedAtServerMs = Date.now();
    this.scheduleFastEmit(16);
  }

  private recordVoteKickServerError(acc: InternalAccount, msg: string): void {
    if (acc === this.guardAccount) return;
    const nowErr = Date.now();
    const isKickContext =
      this.voteKickRun.running ||
      (acc.lastKickTargetAtMs != null && nowErr - acc.lastKickTargetAtMs < 5000) ||
      /KICK_|NOT_IN_ROOM|NOT_IN_CHANNEL|ALREADY_VOTED|VOTE_IN_PROGRESS|IMMUNE/i.test(msg);
    if (!isKickContext) return;
    const formatted = `${acc.username}: ${msg}`;
    this.voteKickRunServerError = formatted;
    if (this.voteKickRun.running && this.voteKickRun.currentLoop > 0) {
      const loopLabel = this.voteKickRun.totalLoops > 0
        ? `Putaran ${this.voteKickRun.currentLoop}/${this.voteKickRun.totalLoops}`
        : `Auto Loop #${this.voteKickRun.currentLoop}`;
      this.voteKickRun.lastResult = `${loopLabel} · ${formatted}`;
    } else {
      this.voteKickRun.lastResult = formatted;
    }
    if (this.voteKickRun.running) {
      const upperMsg = msg.toUpperCase();
      const isAlreadyVoted = /ALREADY_VOTED/.test(upperMsg);
      const isVoteInProgress = /VOTE_IN_PROGRESS/.test(upperMsg);
      if (isAlreadyVoted || isVoteInProgress) {
        const unambiguousTarget = this.getUnambiguousLastKickTarget(acc);
        if (unambiguousTarget) {
          const pairKey = `${acc.id}|${unambiguousTarget.trim().toLowerCase()}`;
          const skipMs = isAlreadyVoted ? 450 : 120;
          const until = nowErr + skipMs;
          if (until > (this.kickSkipTargetUntilByAcc.get(pairKey) ?? 0)) {
            this.kickSkipTargetUntilByAcc.set(pairKey, until);
          }
        }
      } else if (
        !/(NOT_IN_ROOM|NOT_IN_CHANNEL|ALREADY_KICKED|IMMUNE)/i.test(msg) &&
        /(rate[\s_-]*limit|too[\s_-]*fast|slow[\s_-]*down|flood|throttl|busy|try[\s_-]*again|cooldown|limit[\s_-]*exceed)/i.test(
          msg
        )
      ) {
        const nextStreak = Math.min(5, (this.kickThrottleStreakByAcc.get(acc.id) ?? 0) + 1);
        this.kickThrottleStreakByAcc.set(acc.id, nextStreak);
        const perSocketBackoffMs = Math.min(250, Math.round(35 * Math.pow(1.6, nextStreak - 1)));
        this.kickCooldownUntilByAcc.set(acc.id, nowErr + perSocketBackoffMs);
        this.kickThrottleAccIdsInBurst.add(acc.id);
        this.adaptiveThrottleHitsInLoop += 1;
      }
    }
  }

  private extractPacketTimestampMs(
    env: Record<number, bigint | Buffer>,
    jsonEv: Record<string, unknown> | null,
    extraMaps: Array<Record<number, bigint | Buffer>>
  ): number | null {
    const checkMsNum = (val: unknown): number | null => {
      const n = typeof val === 'bigint' ? Number(val) : typeof val === 'number' ? val : NaN;
      return Number.isFinite(n) && n > 1_000_000_000_000 && n < 9_999_999_999_999 ? n : null;
    };
    if (jsonEv) {
      const data = (jsonEv.data && typeof jsonEv.data === 'object' ? jsonEv.data : {}) as Record<string, unknown>;
      for (const cand of [
        jsonEv.serverTimeMs,
        jsonEv.startedAtMs,
        jsonEv.ts,
        jsonEv.timestamp,
        data.serverTimeMs,
        data.startedAtMs,
        data.startedAt,
        data.timestamp,
      ]) {
        const ms = checkMsNum(cand);
        if (ms !== null) return ms;
      }
    }
    const envTs = checkMsNum(env[7]);
    if (envTs !== null) return envTs;
    for (const m of extraMaps) {
      for (const field of [4, 5, 7, 8]) {
        const ms = checkMsNum(m[field]);
        if (ms !== null) return ms;
      }
    }
    return null;
  }

  private extractEnvelopeBodyBuffer(
    env: Record<number, bigint | Buffer>,
    preferredFields: number[]
  ): Buffer {
    for (const f of preferredFields) {
      const val = env[f];
      if (val instanceof Buffer && val.length > 0) return val;
    }
    for (let f = 10; f <= 29; f++) {
      const val = env[f];
      if (val instanceof Buffer && val.length > 0) return val;
    }
    return Buffer.alloc(0);
  }

  private extractPrintableUtf8Strings(buf: Buffer): string[] {
    if (!buf || buf.length === 0) return [];
    const rawStr = buf
      .toString('utf8')
      .replace(/\x1b\[[0-9;?]*[A-Za-z]/g, ' ')
      .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\ufffd]+/g, '\n');
    return rawStr
      .split('\n')
      .map((s) => s.replace(/\s+/g, ' ').trim())
      .filter((s) => s.length >= 3 && /[a-zA-Z0-9]/.test(s));
  }

  private extractAllEnvelopeStrings(
    env: Record<number, bigint | Buffer>,
    raw: Buffer
  ): string[] {
    const out: string[] = [];
    const seen = new Set<string>();
    const add = (s: string) => {
      const clean = this.cleanNoticeText(s);
      if (clean && !seen.has(clean)) {
        seen.add(clean);
        out.push(clean);
      }
    };
    for (const [k, v] of Object.entries(env)) {
      const fieldNum = Number(k);
      if (fieldNum >= 10 && v instanceof Buffer && v.length > 0) {
        for (const s of this.extractStringsFromProtobuf(v)) add(s);
        for (const s of this.extractPrintableUtf8Strings(v)) add(s);
      }
    }
    for (const s of this.extractPrintableUtf8Strings(raw)) add(s);
    return out;
  }

  private collectJsonStrings(val: unknown, depth = 0): string[] {
    if (depth > 5 || val === null || val === undefined) return [];
    if (typeof val === 'string') return val.trim() ? [val.trim()] : [];
    if (Array.isArray(val)) {
      const out: string[] = [];
      for (const item of val.slice(0, 30)) {
        out.push(...this.collectJsonStrings(item, depth + 1));
      }
      return out;
    }
    if (typeof val === 'object') {
      const out: string[] = [];
      for (const v of Object.values(val as Record<string, unknown>).slice(0, 40)) {
        out.push(...this.collectJsonStrings(v, depth + 1));
      }
      return out;
    }
    return [];
  }

  private extractStringsFromProtobuf(buf: Buffer, depth = 0): string[] {
    if (!buf || buf.length === 0 || depth > 6) return [];
    const results: string[] = [];
    const entries = decodeProtobufEntries(buf);
    if (entries.length === 0) {
      const rawText = buf
        .toString('utf8')
        .replace(/\x1b\[[0-9;?]*[A-Za-z]/g, ' ')
        .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\ufffd]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
      if (rawText && /[a-zA-Z0-9]/.test(rawText)) {
        results.push(rawText);
      }
      return results;
    }
    for (const entry of entries) {
      if (entry.wireType === 2 && entry.bytes && entry.bytes.length > 0) {
        const rawUtf8 = entry.bytes.toString('utf8').replace(/\x1b\[[0-9;?]*[A-Za-z]/g, ' ');
        const hasBinaryBytes = /[\x00-\x08\x0e-\x1f\ufffd]/.test(rawUtf8);
        if (depth < 6) {
          const nested = decodeProtobufEntries(entry.bytes);
          if (nested.length > 0 && nested.some((n) => n.fieldNumber >= 1 && n.fieldNumber <= 32)) {
            const subStrings = this.extractStringsFromProtobuf(entry.bytes, depth + 1);
            if (subStrings.length > 0) {
              results.push(...subStrings);
              if (hasBinaryBytes) {
                continue;
              }
            }
          }
        }
        const txt = rawUtf8
          .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\ufffd]/g, ' ')
          .replace(/\s+/g, ' ')
          .trim();
        if (txt.length >= 2 && /[a-zA-Z0-9]/.test(txt)) {
          results.push(txt);
        }
      }
    }
    return results;
  }

  private isVoteEndedText(text: string): boolean {
    const clean = text.trim();
    if (!clean) return false;
    return /\b(has been kicked|was kicked|kicked from|telah dikick|telah dikeluarkan|terkick|vote\s+(?:has\s+)?passed|vote\s+(?:has\s+)?failed|vote\s+(?:has\s+)?expired|vote\s+(?:has\s+)?cancelled|vote\s+(?:has\s+)?canceled|vote\s+(?:has\s+)?ended|no longer in room|vote\s+gagal|vote\s+batal)\b|(?<!\bif\s)\bnot enough votes\b/i.test(
      clean
    );
  }

  private extractVoteEndedTarget(text: string, roomId?: string): string | null {
    const clean = this.normalizeKickNoticeText(text);
    if (!clean) return null;
    const fromKick = this.extractKickedTargetFromNotice(clean, roomId);
    if (fromKick) return fromKick;
    const mVoteTarget = clean.match(
      /\bvote\s+(?:to\s+kick|for|on|against)\s+([@a-z0-9_.-]{2,34}(?:\[\d+\])?)\s+(?:has\s+|was\s+|is\s+)*(?:passed|failed|expired|cancelled|canceled|ended|gagal|batal|no\s+longer\s+in\s+room)\b/i
    );
    if (mVoteTarget?.[1]) {
      const cand = this.normalizeActorToken(mVoteTarget[1]);
      if (cand) return cand;
    }
    const mTargetFirst = clean.match(
      /(?:^|\s|\]|\*)([@a-z0-9_.-]{2,34}(?:\[\d+\])?)\s+(?:has\s+been\s+kicked|was\s+kicked|kicked\s+from|telah\s+dikick|telah\s+dikeluarkan|terkick|is\s+no\s+longer\s+in\s+room)\b/i
    );
    if (mTargetFirst?.[1]) {
      const cand = this.normalizeActorToken(mTargetFirst[1]);
      if (cand) return cand;
    }
    return null;
  }

  private parseVoteKickAnnouncement(
    text: string,
    roomId?: string
  ): { durationMs: number; target: string | null } | null {
    const clean = text
      .replace(/\x1b\[[0-9;]*m/g, '')
      .replace(/<\/?[a-z0-9]+[^>]*>/gi, ' ')
      .replace(/\0/g, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (!clean) return null;
    if (this.isVoteEndedText(clean)) {
      return null;
    }

    // MigPy server vote announcement format (including "A vote to kick <user>..." variants
    // with or without "been", "votes needed", filler nouns, or alt orderings):
    const matchFull = clean.match(
      /(?:\ba\s+)?\bvote\s+to\s+kick\s+(?:(?:the\s+)?(?:user|member|player|account|akun)\s+)?["'`*]*([@a-z0-9_.-]{2,34}(?:\[\d+\])?)["'`*]*(?:\s*\(\d+\))?\s+(?:has\s+been\s+|has\s+|was\s+)?(?:started|initiated|opened|called)(?:\s+by\s+["'`*]*[@a-z0-9_.-]{2,34}(?:\[\d+\])?["'`*]*)?\b.*?\b\d+\s+(?:more\s+)?votes?\s+needed\b.*?\b(\d{1,6})\s*(ms|s|sec|secs|second|seconds|detik|dtk)\s+(?:remaining|left)\b/i
    );
    const matchCompact =
      !matchFull
        ? clean.match(
            /(?:\ba\s+)?\bvote\s+to\s+kick\s+(?:(?:the\s+)?(?:user|member|player|account|akun)\s+)?["'`*]*([@a-z0-9_.-]{2,34}(?:\[\d+\])?)["'`*]*(?:\s*\(\d+\))?\s+(?:(?:has\s+been\s+|has\s+|was\s+)?(?:started|initiated|opened|called)|is\s+(?:in\s+progress|active|open|pending|underway)|requires\s+\d+\s+(?:more\s+)?votes?|[-:.,(]?\s*\d+\s+(?:more\s+)?votes?\s+needed|[-:.,(]?\s*\d+\s*\/\s*\d+\s+votes?)(?:\s+by\s+["'`*]*[@a-z0-9_.-]{2,34}(?:\[\d+\])?["'`*]*)?(?:.*?\b(\d{1,6})\s*(ms|s|sec|secs|second|seconds|detik|dtk)\s+(?:remaining|left)\b|.*?\b(?:expire|expires|ends?)\s+in\s+(\d{1,6})\s*(ms|s|sec|secs|second|seconds|detik|dtk)\b)?/i
          )
        : null;
    const matchAltOrder =
      !matchFull && !matchCompact
        ? clean.match(
            /(?:\b(?:vote[\s_-]*kick|kick[\s_-]*vote|vote\s+to\s+kick)\b.*?\b(?:has\s+been\s+|has\s+|was\s+|is\s+)*(?:started|initiated|opened|called|dimulai)(?:\s+by\s+["'`*]*[@a-z0-9_.-]{2,34}(?:\[\d+\])?["'`*]*)?\s+(?:for|on|against|to\s+kick|terhadap|ke|untuk)\s+(?:(?:the\s+)?(?:user|member|player|account|akun)\s+)?["'`*]*([@a-z0-9_.-]{2,34}(?:\[\d+\])?)["'`*]*(?:.*?\b(\d{1,6})\s*(ms|s|sec|secs|second|seconds|detik|dtk)\s+(?:remaining|left)\b)?)/i
          )
        : null;
    const matchColonVote =
      !matchFull && !matchCompact && !matchAltOrder
        ? clean.match(
            /\ba\s+vote\s+to\s+kick\s*(?:[:=]|->)\s*(?:(?:the\s+)?(?:user|member|player|account|akun)\s+)?["'`*]*([@a-z0-9_.-]{2,34}(?:\[\d+\])?)["'`*]*(?:.*?\b(\d{1,6})\s*(ms|s|sec|secs|second|seconds|detik|dtk)\s+(?:remaining|left)\b)?/i
          )
        : null;
    const matchDirectVote =
      !matchFull && !matchCompact && !matchAltOrder && !matchColonVote
        ? clean.match(
            /(?:^|[:\]\s])(?:a\s+)?vote\s+to\s+kick\s+(?:(?:the\s+)?(?:user|member|player|account|akun)\s+)?["'`*]*([@a-z0-9_.-]{2,34}(?:\[\d+\])?)["'`*]*(?:\s*\(\d+(?:\/\d+(?:\s+votes?)?)?\))?(?:\s+(?:by|oleh)\s+["'`*]*[@a-z0-9_.-]{2,34}(?:\[\d+\])?["'`*]*)?(?:(?:[.,!:;-]|\s+)+.*?\b(\d{1,6})\s*(ms|s|sec|secs|second|seconds|detik|dtk)\s+(?:remaining|left)\b|.*?\b(?:expire|expires|ends?)\s+in\s+(\d{1,6})\s*(ms|s|sec|secs|second|seconds|detik|dtk)\b|\s*[:(]\s*\d+\s*\/\s*\d+\s*votes?\b|\s+[.,!]|\s*$)/i
          )
        : null;
    const matchPassive =
      !matchFull && !matchCompact && !matchAltOrder && !matchColonVote && !matchDirectVote
        ? clean.match(
            /["'`*]*([@a-z0-9_.-]{2,34}(?:\[\d+\])?)["'`*]*\s+(?:is\s+being\s+vote[\s_-]*kicked|is\s+up\s+for\s+(?:a\s+)?(?:vote[\s_-]*kick|kick[\s_-]*vote)|is\s+facing\s+(?:a\s+)?(?:vote[\s_-]*kick|kick[\s_-]*vote))(?:.*?\b(\d{1,6})\s*(ms|s|sec|secs|second|seconds|detik|dtk)\s+(?:remaining|left)\b)?/i
          )
        : null;
    const match =
      matchFull ||
      matchCompact ||
      matchAltOrder ||
      matchColonVote ||
      matchDirectVote ||
      matchPassive;
    if (!match) return null;

    const rawTarget = match[1]
      .replace(/\[\d+\]$/, '')
      .replace(/^[.,:;!?()"'*`@\s<>[\]]+|[.,:;!?()"'*`@\s<>[\]]+$/g, '')
      .trim();
    if (
      /^(?:a|an|the|to|in|is|was|has|been|vote|votes|kick|kicked|needed|more|remaining|left|room|channel|started|initiated|opened|called|active|pending|progress|dimulai|aktif|user|member|player|account|akun|by|oleh|for|on|against|untuk|terhadap|ke)$/i.test(
        rawTarget
      )
    ) {
      return null;
    }
    const durationToken = match[2] || match[4] || '';
    const durationVal = durationToken ? Number(durationToken) : NaN;
    const unit = (match[3] || match[5] || 's').toLowerCase();
    const rawDurationMs = Number.isFinite(durationVal)
      ? unit === 'ms'
        ? durationVal
        : durationVal * 1000
      : 60_000;
    const durationMs = Number.isFinite(rawDurationMs)
      ? Math.max(0, Math.min(600_000, Math.round(rawDurationMs)))
      : 60_000;

    const extracted = this.extractKnownTargetFromText(rawTarget, roomId);
    const target = extracted || rawTarget || null;
    return { durationMs, target };
  }

  private recordCounterVoteThreat(rawUser: string, weight = 1): void {
    const clean = rawUser.trim().replace(/^@+/, '');
    const lower = clean.toLowerCase();
    if (!lower || !/^[a-z0-9._-]{2,32}$/.test(lower)) return;
    if (
      /^(someone|anyone|everyone|nobody|user|player|member|room|channel|system|admin|server|vote|votes|voting|kick|kicked|the|you|has|was|for|from|oleh|dari)$/.test(
        lower
      )
    ) {
      return;
    }
    if (this.isOwnSquadAccount(lower)) return;
    const isWhitelisted = this.voteKickConfig.whitelist.some(
      (w) => w.trim().toLowerCase() === lower
    );
    if (isWhitelisted) return;

    const nowMs = Date.now();
    // Prune expired threats (>90s)
    for (const [k, v] of this.counterVoteThreats.entries()) {
      if (nowMs - v.lastAtMs > 90_000) this.counterVoteThreats.delete(k);
    }
    const existing = this.counterVoteThreats.get(lower);
    this.counterVoteThreats.set(lower, {
      username: clean,
      lastAtMs: nowMs,
      score: Math.min(20, (existing?.score ?? 0) + Math.max(1, weight)),
    });
    if (this.counterVoteThreats.size > 64) {
      let oldestKey: string | null = null;
      let oldestAt = Infinity;
      for (const [k, v] of this.counterVoteThreats.entries()) {
        if (v.lastAtMs < oldestAt) {
          oldestAt = v.lastAtMs;
          oldestKey = k;
        }
      }
      if (oldestKey) this.counterVoteThreats.delete(oldestKey);
    }
  }

  private recordCounterVoteThreatFromText(text: string, weight = 1): void {
    if (!text) return;
    const patterns = [
      /\b(?:by|oleh|from|dari)\s+@?([a-z0-9._-]{2,32})\b/i,
      /\b@?([a-z0-9._-]{2,32})\s+(?:has\s+)?(?:started|initiated|called|opened|memulai)\s+(?:a\s+)?(?:vote|kick)/i,
      /\b@?([a-z0-9._-]{2,32})\s+(?:voted|votes|voting)\s+(?:to\s+)?kick/i,
    ];
    for (const re of patterns) {
      const m = re.exec(text);
      if (m && m[1]) {
        this.recordCounterVoteThreat(m[1], weight);
        return;
      }
    }
  }

  private handleDetectedServerVoteKick(params: {
    acc: InternalAccount;
    roomId: string;
    target: string | null;
    baseDurationMs: number;
    packetTsMs: number | null;
    detectedPerfMs: number;
    eventText: string;
  }): void {
    if (this.destroyed) return;
    const configuredRoomRaw = this.voteKickConfig.roomId.trim();
    const configuredRoomLower = configuredRoomRaw.toLowerCase();
    let resolvedIncomingRoom = params.roomId.trim();
    const incomingRoomLower = resolvedIncomingRoom.toLowerCase();
    const accInIncomingRoom =
      Boolean(incomingRoomLower) &&
      Boolean(this.findMatchingJoinedRoom(params.acc, incomingRoomLower));
    if (
      configuredRoomRaw &&
      incomingRoomLower &&
      incomingRoomLower !== 'unknown' &&
      incomingRoomLower !== 'system' &&
      !this.roomsLooselyMatch(configuredRoomRaw, resolvedIncomingRoom) &&
      !accInIncomingRoom
    ) {
      const matchedCfgRoomOnAcc = this.findMatchingJoinedRoom(params.acc, configuredRoomRaw);
      const isNumericRoomAlias = /^\d+$/.test(incomingRoomLower) && !/^\d+$/.test(configuredRoomLower);
      const accOnlyInCfgRoom =
        Boolean(matchedCfgRoomOnAcc) &&
        Array.from(params.acc.joinedRooms).every((r) => this.roomsLooselyMatch(r, configuredRoomRaw));
      if (isNumericRoomAlias && accOnlyInCfgRoom) {
        this.rememberCanonicalRoomId(configuredRoomRaw, resolvedIncomingRoom);
        resolvedIncomingRoom = matchedCfgRoomOnAcc || configuredRoomRaw;
      } else {
        return;
      }
    }

    const nowMs = Date.now();
    const resolvedIncomingLower = resolvedIncomingRoom.toLowerCase();
    const effectiveRoom =
      resolvedIncomingLower && resolvedIncomingLower !== 'unknown' && resolvedIncomingLower !== 'system'
        ? resolvedIncomingLower
        : configuredRoomLower;
    const effectiveRoomKey = this.normalizeRoomKey(effectiveRoom).replace(/[\s-]+/g, '-');
    const targetLower = (params.target || '').trim().toLowerCase();
    const roomTargetKey = `${effectiveRoomKey}|${targetLower}`;

    const prevTargetLower = (this.voteTimer.detectedTarget || '').trim().toLowerCase();
    const isDifferentTarget =
      Boolean(targetLower) && Boolean(prevTargetLower) && targetLower !== prevTargetLower;
    const liveRemainingMs =
      this.voteTimer.running && this.voteTimerDeadlinePerfMs !== null
        ? Math.max(0, Math.round(this.voteTimerDeadlinePerfMs - getPerfNow()))
        : this.voteTimer.remainingMs;
    const isExplicitStartAnnouncement =
      /\b(?:(?:has\s+(?:been\s+)?|was\s+)?(?:started|initiated|opened|called)|dimulai)\b/i.test(
        params.eventText
      );
    const isRestartedSameTargetVote =
      isExplicitStartAnnouncement &&
      !isDifferentTarget &&
      params.baseDurationMs > liveRemainingMs + 5_000 &&
      nowMs - this.lastVoteStartedAtMs >= 5_000;
    const isStrictlyLongerVote = params.baseDurationMs > this.voteTimer.initialMs + 5_000;
    const isFreshVoteRound =
      !this.voteTimer.running ||
      isDifferentTarget ||
      isStrictlyLongerVote ||
      isRestartedSameTargetVote;

    if (params.target && !this.isOwnSquadVoteInitiator(params.eventText)) {
      this.recordCounterVoteThreatFromText(params.eventText, 2);
      this.tryAutoSuicideAssist(
        resolvedIncomingRoom,
        params.target,
        params.baseDurationMs,
        params.acc,
        {
          forceNewRound: isFreshVoteRound,
        }
      );
    }

    if (this.voteTimer.running) {
      if (!isDifferentTarget && !isStrictlyLongerVote && !isRestartedSameTargetVote) {
        return;
      }
    } else if (
      this.lastVoteRoomTargetKey === roomTargetKey &&
      this.lastVoteInitialMs > 0 &&
      nowMs - this.lastVoteStartedAtMs < this.lastVoteInitialMs + 5_000 &&
      (params.baseDurationMs < this.lastVoteInitialMs ||
        (this.voteTimer.awaitingReset && params.baseDurationMs <= this.lastVoteInitialMs))
    ) {
      return;
    }

    const dedupKey = `${effectiveRoomKey}|${targetLower}|${params.baseDurationMs}`;
    if (
      this.voteTimer.running &&
      this.lastDetectedVoteKey === dedupKey &&
      nowMs - this.lastDetectedVoteAtMs < 15_000
    ) {
      return;
    }
    this.lastDetectedVoteKey = dedupKey;
    this.lastDetectedVoteAtMs = nowMs;
    this.lastVoteRoomTargetKey = roomTargetKey;
    this.lastVoteStartedAtMs = nowMs;
    this.lastVoteInitialMs = params.baseDurationMs;
    if (isFreshVoteRound && targetLower) {
      const suffix = `|${targetLower}`;
      for (const key of Array.from(this.kickSkipTargetUntilByAcc.keys())) {
        if (key.endsWith(suffix)) this.kickSkipTargetUntilByAcc.delete(key);
      }
    }

    const sync = this.getKickSyncMetrics(params.roomId);
    const pingLagMs = params.acc.rttMinMs ?? params.acc.latencyMs ?? sync.minRttMs ?? sync.rttMs;
    const oneWayPingMs = pingLagMs !== null ? Math.max(0, Math.round(pingLagMs / 2)) : 0;
    if (params.packetTsMs !== null) {
      this.recordClockSkewSample(
        params.acc,
        params.packetTsMs,
        null,
        nowMs,
        pingLagMs ?? 120,
        'packet'
      );
    }
    const updatedSync = this.getKickSyncMetrics(params.roomId);
    let networkLagMs = oneWayPingMs;
    if (params.packetTsMs !== null) {
      const correctedAgeMs = nowMs + updatedSync.skewMs - params.packetTsMs;
      const maxPlausibleTransitMs = Math.max(150, Math.round((pingLagMs ?? 200) * 1.5));
      if (correctedAgeMs >= 0 && correctedAgeMs <= maxPlausibleTransitMs) {
        networkLagMs = correctedAgeMs;
      }
    }
    // startServerVoteTimer already anchors to detectedPerfMs, so do NOT add processingMs here
    const totalLagMs = Math.max(0, Math.round(networkLagMs));

    this.addLog({
      direction: 'system',
      accountId: params.acc.id,
      username: params.acc.username,
      channel: 'SYSTEM',
      frameType: 'VOTE_TIMER_DETECTED',
      payload: {
        roomId: params.roomId,
        target: params.target,
        baseDurationMs: params.baseDurationMs,
        jedaMs: totalLagMs,
        rttMs: pingLagMs,
        jitterMs: updatedSync.jitterMs,
        oneWayLeadMs: updatedSync.leadMs ?? updatedSync.oneWayMs,
        clockSkewMs: updatedSync.skewMs,
        skewSource: updatedSync.source,
        adjustedRemainingMs: Math.max(0, params.baseDurationMs - totalLagMs),
      },
    });

    this.startServerVoteTimer({
      durationMs: params.baseDurationMs,
      lagMs: totalLagMs,
      oneWayLeadMs: updatedSync.leadMs ?? updatedSync.oneWayMs,
      clockSkewMs: updatedSync.skewMs,
      source: 'server_vote',
      roomId: resolvedIncomingRoom,
      target: params.target,
      eventText: params.eventText,
      detectedAtPerfMs: params.detectedPerfMs,
      detectedAtWallMs: nowMs,
      packetTsMs: params.packetTsMs,
    });
    // Refresh RTT/skew automatically while vote timer counts down toward Kick All
    this.maybeAutoPingRoom(resolvedIncomingRoom, 5_000);
  }

  private async verifyDuelKickedTargetsViaRest(
    roomId: string,
    expectedEpoch: number
  ): Promise<void> {
    if (this.destroyed || this.duelRosterVerifyInFlight || expectedEpoch !== this.duelVerifyEpoch) {
      return;
    }
    const cleanRoom = this.resolveRoomIdFromActiveSockets(roomId);
    if (!cleanRoom) return;
    const roomLower = cleanRoom.toLowerCase();
    const attemptedSnapshot = new Set<string>();
    for (const [k, set] of this.kickAttemptedByRoom.entries()) {
      if (k === roomLower || this.roomsLooselyMatch(k, cleanRoom)) {
        for (const t of set) attemptedSnapshot.add(t);
      }
    }
    if (attemptedSnapshot.size === 0) return;

    const candidateTargets = this.voteKickConfig.targets.filter((t) => {
      const lower = t.toLowerCase();
      return attemptedSnapshot.has(lower) && !this.isTargetKicked(t);
    });
    if (candidateTargets.length === 0) return;

    this.duelRosterVerifyInFlight = true;
    try {
      const presentUsers = await this.fetchRoomUsernamesSilent(cleanRoom);
      if (
        !presentUsers ||
        presentUsers.size === 0 ||
        this.destroyed ||
        expectedEpoch !== this.duelVerifyEpoch
      ) {
        return;
      }
      const inRoomSquad = this.getSortedReadyAccountsForFlood().filter((a) =>
        Boolean(this.findMatchingJoinedRoom(a, cleanRoom))
      );
      if (
        inRoomSquad.length > 0 &&
        !inRoomSquad.some((a) => presentUsers.has(a.username.toLowerCase()))
      ) {
        // Stale/wrong-room/incomplete REST roster: never poison kickedTargets from it
        return;
      }
      // Keep roster check read-only; do not mark targets as kicked solely from REST roster absence.
      // Only confirmed server kick notices/results should populate kickedTargets.
    } finally {
      this.duelRosterVerifyInFlight = false;
    }
  }

  private scheduleDuelPostRunVerify(roomId: string, expectedEpoch: number): void {
    if (this.duelPostRunVerifyTimer) {
      clearTimeout(this.duelPostRunVerifyTimer);
      this.duelPostRunVerifyTimer = null;
    }
    const cleanRoom = roomId.trim();
    if (!cleanRoom || this.destroyed) return;
    this.duelPostRunVerifyTimer = setTimeout(() => {
      this.duelPostRunVerifyTimer = null;
      if (this.destroyed || expectedEpoch !== this.duelVerifyEpoch) return;
      void this.verifyDuelKickedTargetsViaRest(cleanRoom, expectedEpoch);
    }, 350);
  }

  private splitKickAccountsForRoom(roomId: string): {
    inRoom: InternalAccount[];
    fallback: InternalAccount[];
  } {
    const allReady = this.getSortedReadyAccountsForFlood();
    if (allReady.length === 0) return { inRoom: [], fallback: [] };
    const inRoom: InternalAccount[] = [];
    const desiredOnly: InternalAccount[] = [];
    const otherReady: InternalAccount[] = [];
    for (const acc of allReady) {
      if (
        acc === this.guardAccount ||
        !acc.udpSocket ||
        !acc.udpSessionId ||
        !acc.sessionKey ||
        acc.sessionKey.length === 0
      )
        continue;
      if (this.findMatchingJoinedRoom(acc, roomId)) {
        inRoom.push(acc);
      } else if (Array.from(acc.desiredRooms).some((r) => this.roomsLooselyMatch(r, roomId))) {
        desiredOnly.push(acc);
      } else {
        otherReady.push(acc);
      }
    }
    return {
      inRoom,
      fallback:
        desiredOnly.length > 0 && otherReady.length > 0
          ? [...desiredOnly, ...otherReady]
          : desiredOnly.length > 0
            ? desiredOnly
            : otherReady,
    };
  }

  private getActiveKickAccountsForRoom(roomId: string): InternalAccount[] {
    const { inRoom, fallback } = this.splitKickAccountsForRoom(roomId);
    return inRoom.length > 0 ? [...inRoom, ...fallback] : fallback;
  }

  private getRotatedKickAccountsForRoom(roomId: string, offset: number): InternalAccount[] {
    const { inRoom, fallback } = this.splitKickAccountsForRoom(roomId);
    const rotate = (list: InternalAccount[]): InternalAccount[] => {
      if (list.length <= 1) return list;
      const shift = ((offset % list.length) + list.length) % list.length;
      if (shift === 0) return list;
      return [...list.slice(shift), ...list.slice(0, shift)];
    };
    // Keep confirmed in-room sockets strictly ahead of fallback/desired-only sockets
    return inRoom.length > 0 ? [...rotate(inRoom), ...rotate(fallback)] : rotate(fallback);
  }

  private triggerRejoinForMissingDesiredSockets(roomId: string): void {
    const nowMs = Date.now();
    const roomLower = roomId.trim().toLowerCase();
    for (const acc of this.getSortedReadyAccountsForFlood()) {
      if (acc === this.guardAccount || acc.pendingJoin) continue;
      if (!acc.udpSessionId || !acc.sessionKey) continue;
      if (this.findMatchingJoinedRoom(acc, roomId)) continue;
      let targetJoinRoom =
        Array.from(acc.desiredRooms).find((r) => this.roomsLooselyMatch(r, roomId)) || '';
      if (!targetJoinRoom) {
        if (acc.desiredRooms.size > 0) continue;
        let leftUntil = acc.leftCooldownUntilByRoom.get(roomLower) ?? 0;
        if (leftUntil <= nowMs) {
          for (const [leftKey, until] of acc.leftCooldownUntilByRoom.entries()) {
            if (until > nowMs && this.roomsLooselyMatch(leftKey, roomId)) {
              leftUntil = until;
              break;
            }
          }
        }
        if (leftUntil > nowMs) continue;
        targetJoinRoom = roomId;
        acc.desiredRooms.add(roomId);
      }
      if (acc.lastAutoRejoinAtMs && nowMs - acc.lastAutoRejoinAtMs < 3_000) continue;
      acc.lastAutoRejoinAtMs = nowMs;
      this.enqueueJoinRoom(acc, targetJoinRoom);
    }
  }

  private normalizeActorToken(raw: string): string {
    return raw
      .replace(/\[\d+\]$/, '')
      .replace(/^[.,:;!?()"'@\s<>[\]]+|[.,:;!?()"'@\s<>[\]]+$/g, '')
      .trim()
      .toLowerCase();
  }

  private isOwnSquadAccount(raw: string): InternalAccount | undefined {
    const clean = this.normalizeActorToken(raw);
    if (!clean) return undefined;
    for (const acc of this.accounts.values()) {
      if (
        acc.username.toLowerCase() === clean ||
        (Boolean(acc.userId) && acc.userId!.toLowerCase() === clean)
      ) {
        return acc;
      }
    }
    return undefined;
  }

  private isOwnSquadVoteInitiator(eventText: string): boolean {
    const matches = eventText.matchAll(
      /\b(?:started\s+by|initiated\s+by|requested\s+by|called\s+by|dimulai\s+oleh|by|oleh)\s+([@a-z0-9_.-]{2,34}(?:\[\d+\])?)/gi
    );
    for (const m of matches) {
      if (m[1] && this.isOwnSquadAccount(m[1])) {
        return true;
      }
    }
    return false;
  }

  private clearAutoSuicideRetryTimers(targetLower?: string): void {
    if (targetLower) {
      const clean = targetLower.trim().toLowerCase();
      const timer = this.autoSuicideRetryTimers.get(clean);
      if (timer) {
        clearTimeout(timer);
        this.autoSuicideRetryTimers.delete(clean);
      }
      return;
    }
    for (const timer of this.autoSuicideRetryTimers.values()) {
      clearTimeout(timer);
    }
    this.autoSuicideRetryTimers.clear();
  }

  private clearActiveEnemyVoteTarget(targetLower: string, roomId?: string): void {
    const clean = targetLower.trim().toLowerCase();
    if (!clean) return;
    const existing = this.activeEnemyVoteOnSquad.get(clean);
    if (!existing) {
      this.clearAutoSuicideRetryTimers(clean);
      return;
    }
    if (
      roomId &&
      roomId.trim() &&
      !['unknown', 'system'].includes(roomId.trim().toLowerCase()) &&
      existing.roomKey
    ) {
      const incomingKey = this.getSuicideRoomKey(roomId);
      if (
        incomingKey &&
        existing.roomKey !== incomingKey &&
        (!existing.roomId || !this.roomsLooselyMatch(existing.roomId, roomId))
      ) {
        return;
      }
    }
    this.activeEnemyVoteOnSquad.delete(clean);
    this.clearAutoSuicideRetryTimers(clean);
    this.removeAutoSuicidedTarget(clean, roomId);
  }

  private tryDetectAndSuicideSquadTarget(
    roomId: string,
    eventText: string,
    sourceAcc?: InternalAccount,
    options?: { forceVoteContext?: boolean }
  ): void {
    if (this.destroyed) return;
    const clean = eventText
      .replace(/\x1b\[[0-9;]*m/g, '')
      .replace(/<\/?[a-z0-9]+[^>]*>/gi, ' ')
      .replace(/["'`*]+/g, '')
      .replace(/\0/g, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (!clean || this.isVoteEndedText(clean)) return;
    if (
      /KICK_TARGET_NOT_IN_ROOM|NOT_IN_ROOM|ALREADY_VOTED|INVALID|COOLDOWN|IMMUNE|PERMISSION_DENIED|UNAUTHORIZED/i.test(
        clean
      )
    ) {
      return;
    }
    if (this.isOwnSquadVoteInitiator(clean)) {
      return;
    }

    const stopWords = new Set([
      'for',
      'on',
      'against',
      'to',
      'by',
      'from',
      'started',
      'start',
      'initiated',
      'requested',
      'called',
      'open',
      'opened',
      'running',
      'progress',
      'ongoing',
      'active',
      'pending',
      'status',
      'needed',
      'more',
      'votes',
      'vote',
      'voted',
      'voting',
      'kick',
      'kicked',
      'kicking',
      'votekick',
      'kickvote',
      'target',
      'victim',
      'user',
      'username',
      'userid',
      'user_id',
      'target_user',
      'member',
      'player',
      'account',
      'akun',
      'room',
      'channel',
      'has',
      'have',
      'been',
      'is',
      'are',
      'was',
      'were',
      'will',
      'would',
      'being',
      'new',
      'now',
      'currently',
      'already',
      'please',
      'want',
      'wants',
      'trying',
      'try',
      'remove',
      'ban',
      'off',
      'out',
      'in',
      'at',
      'of',
      'the',
      'a',
      'an',
      'with',
      'seconds',
      'sec',
      'secs',
      'remaining',
      'left',
      'time',
      'timer',
      'detik',
      'dtk',
      'dimulai',
      'memulai',
      'diminta',
      'diajukan',
      'berjalan',
      'berlangsung',
      'dipilih',
      'dikeluarkan',
      'terhadap',
      'ke',
      'untuk',
      'dari',
      'oleh',
      'pada',
      'dalam',
      'yang',
      'yg',
      'sedang',
      'telah',
      'sudah',
      'akan',
      'ingin',
      'mau',
      'ini',
      'itu',
      'adalah',
      'di',
      'aktif',
    ]);

    const hasVoteKickContext =
      Boolean(options?.forceVoteContext) ||
      /(?:vote[\s_-]*kick|kick[\s_-]*vote|votekick|kickvote)/i.test(clean) ||
      (/(?:vote[sd]?|voting)/i.test(clean) && /kick(?:ed|ing)?/i.test(clean));

    // Strip "by <initiator>" / "oleh <initiator>" clauses before target extraction so an enemy initiator
    // can never shadow the actual target username in patterns like "started by enemy_1 for squad_1".
    const cleanWithoutInitiator = clean
      .replace(
        /\b(?:started|initiated|requested|called|dimulai)\s+(?:by|oleh)\s+[@a-z0-9_.-]{2,34}(?:\[\d+\])?/gi,
        ' '
      )
      .replace(/\b(?:by|oleh)\s+[@a-z0-9_.-]{2,34}(?:\[\d+\])?/gi, ' ')
      .replace(/\s+/g, ' ')
      .trim();

    const explicitPatterns: RegExp[] = [
      /(?:\ba\s+)?(?:vote\s+to\s+kick|voted?\s+(?:to\s+)?kick|voting\s+(?:to\s+)?kick)\s*(?:[:=]|->)?\s*(?:for|on|against|terhadap|ke|untuk)?\s*(?:(?:the\s+)?(?:user|member|player|account|akun)\s+)?([@a-z0-9_.-]{2,34}(?:\[\d+\])?)/i,
      /(?:vote\s+(?:started|initiated|opened|active|called)\s+(?:for|on|against|to\s+kick|to\s+remove|terhadap|ke|untuk))\s*[:=]?\s*(?:(?:the\s+)?(?:user|member|player|account|akun)\s+)?([@a-z0-9_.-]{2,34}(?:\[\d+\])?)/i,
      /([@a-z0-9_.-]{2,34}(?:\[\d+\])?)\s+(?:is\s+being\s+voted|is\s+being\s+vote[\s_-]*kicked|has\s+been\s+nominated\s+for\s+(?:a\s+)?kick|is\s+up\s+for\s+(?:a\s+)?vote[\s_-]*kick|is\s+facing\s+(?:a\s+)?(?:vote[\s_-]*kick|kick[\s_-]*vote)|sedang\s+divote|divote\s*kick)/i,
      ...(hasVoteKickContext
        ? [
            /(?:\btarget|\bvictim|\busername|\buser|\bkick_target|\bvote_kick|\bvotekick|\bkickvote)\s*[:=]\s*([@a-z0-9_.-]{2,34}(?:\[\d+\])?)/i,
            /(?:\bfor|\bon|\bagainst|\bterhadap|\bke|\buntuk)\s+(?:(?:the\s+)?(?:user|member|player|account|akun)\s+)?([@a-z0-9_.-]{2,34}(?:\[\d+\])?)/i,
          ]
        : []),
    ];
    for (const pattern of explicitPatterns) {
      const match = cleanWithoutInitiator.match(pattern);
      if (match?.[1]) {
        const candidate = match[1]
          .replace(/\[\d+\]$/, '')
          .replace(/^[.,:;!?()"'@\s<>[\]]+|[.,:;!?()"'@\s<>[\]]+$/g, '');
        const candLower = candidate.toLowerCase();
        if (candidate && !stopWords.has(candLower)) {
          const matchedSquad = this.isOwnSquadAccount(candidate);
          if (matchedSquad) {
            this.tryAutoSuicideAssist(roomId, matchedSquad.username, 60_000, sourceAcc);
          }
          // Always stop once a real explicit target username matched so we NEVER fall through to unrelated tokens
          return;
        }
      }
    }

    const looseKickVotePattern =
      /(?:vote[\s_-]*kick|kick[\s_-]*vote|votekick|kickvote)\s*(?:[:=]|->)?\s*(?:has\s+been\s+|was\s+|is\s+)*(?:started|initiated|requested|called|open|active|dimulai|aktif|status)?\s*(?:for|on|against|to\s+kick|to\s+remove|terhadap|ke|untuk)?\s*(?:(?:the\s+)?(?:user|member|player|account|akun)\s+)?[:=]?\s*([@a-z0-9_.-]{2,34}(?:\[\d+\])?)/i;
    const looseMatch = cleanWithoutInitiator.match(looseKickVotePattern);
    if (looseMatch?.[1]) {
      const candidate = looseMatch[1]
        .replace(/\[\d+\]$/, '')
        .replace(/^[.,:;!?()"'@\s<>[\]]+|[.,:;!?()"'@\s<>[\]]+$/g, '');
      const candLower = candidate.toLowerCase();
      if (candidate && !stopWords.has(candLower)) {
        const matchedSquad = this.isOwnSquadAccount(candidate);
        if (matchedSquad) {
          this.tryAutoSuicideAssist(roomId, matchedSquad.username, 60_000, sourceAcc);
        }
        return;
      }
    }
  }

  private getSuicideRoomKey(roomId: string): string {
    const norm = this.normalizeRoomKey(roomId);
    if (!norm) return '';
    const canonical = this.getCachedCanonicalRoomId(roomId);
    const effective = canonical ? this.normalizeRoomKey(canonical) : norm;
    return effective.replace(/[\s-]+/g, '-');
  }

  private getMaxSuicideTargets(): number {
    return Math.max(1, Math.min(10, Math.floor(this.voteKickConfig.suicideCount ?? 1)));
  }

  private getUsedSuicideTargetsForRoom(roomKey: string, roomId?: string): Set<string> {
    const merged = new Set<string>();
    const hasSpecificRoom =
      Boolean(roomId?.trim()) && !['unknown', 'system'].includes(roomId!.trim().toLowerCase());
    for (const [k, set] of this.autoSuicidedTargetsByRoom.entries()) {
      const matches =
        k === roomKey ||
        (hasSpecificRoom && this.roomsLooselyMatch(k, roomId!)) ||
        (Boolean(roomKey) && this.roomsLooselyMatch(k, roomKey));
      if (!matches) continue;
      for (const lower of set) {
        if (lower) merged.add(lower);
      }
    }
    return merged;
  }

  private removeAutoSuicidedTarget(targetLower: string, roomId?: string): void {
    const clean = targetLower.trim().toLowerCase();
    if (!clean) return;
    const hasSpecificRoom =
      Boolean(roomId?.trim()) && !['unknown', 'system'].includes(roomId!.trim().toLowerCase());
    const incomingKey = hasSpecificRoom ? this.getSuicideRoomKey(roomId!) : '';
    // Keep autoSuicidedTargetsByRoom intact so Target suicide quota is strictly enforced
    // until Suicide is turned OFF, room changes, Reset/Leave All runs, or user raises Target suicide.
    for (const dedupKey of Array.from(this.lastAutoSuicideAtByRoomTarget.keys())) {
      if (!dedupKey.endsWith(`|${clean}`)) continue;
      const kRoom = dedupKey.slice(0, -(clean.length + 1));
      if (
        !hasSpecificRoom ||
        !incomingKey ||
        kRoom === incomingKey ||
        this.roomsLooselyMatch(kRoom, roomId!)
      ) {
        this.lastAutoSuicideAtByRoomTarget.delete(dedupKey);
        this.suicideVotedSocketsByRoomTarget.delete(dedupKey);
      }
    }
    for (const dedupKey of Array.from(this.suicideVotedSocketsByRoomTarget.keys())) {
      if (!dedupKey.endsWith(`|${clean}`)) continue;
      const kRoom = dedupKey.slice(0, -(clean.length + 1));
      if (
        !hasSpecificRoom ||
        !incomingKey ||
        kRoom === incomingKey ||
        this.roomsLooselyMatch(kRoom, roomId!)
      ) {
        this.suicideVotedSocketsByRoomTarget.delete(dedupKey);
      }
    }
  }

  private pruneStaleAutoSuicidedTargets(roomKey: string, roomId?: string): void {
    const usedSet = this.getUsedSuicideTargetsForRoom(roomKey, roomId);
    if (usedSet.size === 0) return;
    const nowMs = Date.now();
    const resolvedRoom = (roomId || '').trim();
    const hasAnyOtherInRoom =
      Boolean(resolvedRoom) &&
      Array.from(this.accounts.values()).some(
        (a) => a.phase === 'ready' && Boolean(this.findMatchingJoinedRoom(a, resolvedRoom))
      );
    for (const lower of usedSet) {
      const active = this.activeEnemyVoteOnSquad.get(lower);
      if (!active || nowMs >= active.expiresAtMs) {
        this.lastAutoSuicideAtByRoomTarget.delete(`${roomKey}|${lower}`);
        this.suicideVotedSocketsByRoomTarget.delete(`${roomKey}|${lower}`);
        if (active) {
          this.activeEnemyVoteOnSquad.delete(lower);
          this.clearAutoSuicideRetryTimers(lower);
        }
        continue;
      }
      if (hasAnyOtherInRoom) {
        const matched = this.isOwnSquadAccount(lower);
        if (!matched || (matched.phase === 'ready' && !this.findMatchingJoinedRoom(matched, resolvedRoom))) {
          this.lastAutoSuicideAtByRoomTarget.delete(`${roomKey}|${lower}`);
          this.suicideVotedSocketsByRoomTarget.delete(`${roomKey}|${lower}`);
          this.activeEnemyVoteOnSquad.delete(lower);
          this.clearAutoSuicideRetryTimers(lower);
        }
      }
    }
  }

  private canSuicideTarget(
    roomKey: string,
    targetLower: string,
    maxOverride?: number,
    roomId?: string
  ): boolean {
    const clean = targetLower.trim().toLowerCase();
    if (!clean) return false;
    this.pruneStaleAutoSuicidedTargets(roomKey, roomId);
    const maxTargets =
      typeof maxOverride === 'number' && Number.isFinite(maxOverride)
        ? Math.max(1, Math.min(10, Math.floor(maxOverride)))
        : this.getMaxSuicideTargets();
    const usedSet = this.getUsedSuicideTargetsForRoom(roomKey, roomId);
    if (usedSet.has(clean)) return true;
    return usedSet.size < maxTargets;
  }

  private recordAutoSuicidedTarget(roomKey: string, targetLower: string): Set<string> {
    const clean = targetLower.trim().toLowerCase();
    let roomSet = this.autoSuicidedTargetsByRoom.get(roomKey);
    if (!roomSet) {
      roomSet = new Set<string>();
      this.autoSuicidedTargetsByRoom.set(roomKey, roomSet);
    }
    if (clean) roomSet.add(clean);
    return roomSet;
  }

  private scheduleAutoSuicideRetry(
    roomId: string,
    targetUsername: string,
    durationMs: number,
    nextAttempt: number,
    sourceAcc?: InternalAccount
  ): void {
    const squadLower = targetUsername.trim().toLowerCase();
    if (!squadLower || nextAttempt > 2 || this.destroyed) return;
    this.clearAutoSuicideRetryTimers(squadLower);
    const delayMs = nextAttempt === 1 ? 250 : 650;
    const timer = setTimeout(() => {
      this.autoSuicideRetryTimers.delete(squadLower);
      if (this.destroyed || !this.voteKickConfig.suicideEnabled) return;
      const active = this.activeEnemyVoteOnSquad.get(squadLower);
      if (!active || Date.now() >= active.expiresAtMs) {
        if (active) this.clearActiveEnemyVoteTarget(squadLower, roomId);
        return;
      }
      const matched = this.isOwnSquadAccount(targetUsername);
      if (!matched) {
        this.clearActiveEnemyVoteTarget(squadLower, roomId);
        return;
      }
      if (matched.phase === 'ready' && !this.findMatchingJoinedRoom(matched, roomId)) {
        // Target already left the room (likely kicked)
        this.clearActiveEnemyVoteTarget(squadLower, roomId);
        return;
      }
      this.tryAutoSuicideAssist(roomId, matched.username, durationMs, sourceAcc, {
        isRetry: true,
        retryAttempt: nextAttempt,
      });
    }, delayMs);
    this.autoSuicideRetryTimers.set(squadLower, timer);
  }

  private getOrCreateSuicideVotedSet(dedupKey: string): Set<string> {
    let set = this.suicideVotedSocketsByRoomTarget.get(dedupKey);
    if (!set) {
      set = new Set<string>();
      this.suicideVotedSocketsByRoomTarget.set(dedupKey, set);
    }
    return set;
  }

  private tryAutoSuicideAssist(
    roomIdRaw: string,
    targetRaw: string,
    durationMs: number,
    sourceAcc?: InternalAccount,
    opts?: { isRetry?: boolean; retryAttempt?: number; forceNewRound?: boolean }
  ): void {
    if (this.destroyed) return;
    const cleanTarget = targetRaw
      .replace(/\[\d+\]$/, '')
      .replace(/^[.,:;!?()"'@\s<>[\]]+|[.,:;!?()"'@\s<>[\]]+$/g, '')
      .trim();
    if (!cleanTarget) return;

    // Only react when the targeted username belongs to our own squad
    const matchedSquad = this.isOwnSquadAccount(cleanTarget);
    if (!matchedSquad) return;

    const cleanRoomArg = roomIdRaw.trim();
    const isValidRoomArg =
      Boolean(cleanRoomArg) &&
      cleanRoomArg.toLowerCase() !== 'unknown' &&
      cleanRoomArg.toLowerCase() !== 'system';
    const rawRoom = isValidRoomArg
      ? cleanRoomArg
      : this.voteKickConfig.roomId.trim() ||
        sourceAcc?.activeRoom?.trim() ||
        (sourceAcc ? Array.from(sourceAcc.joinedRooms)[0]?.trim() || '' : '') ||
        matchedSquad.activeRoom?.trim() ||
        Array.from(matchedSquad.joinedRooms)[0]?.trim() ||
        '';
    if (!rawRoom) return;
    let roomId = this.resolveRoomIdFromActiveSockets(rawRoom);
    let roomKey = this.getSuicideRoomKey(roomId);
    const squadLower = matchedSquad.username.toLowerCase();
    const nowMs = Date.now();
    const isRetry = Boolean(opts?.isRetry);
    const retryAttempt = opts?.retryAttempt ?? 0;
    const forceNewRound = Boolean(opts?.forceNewRound);

    // Resolve live joined room directly from receiving/targeted socket when voteKickConfig.roomId
    // is empty/stale or the event carried an alias/numeric room ID (no leave/enter/LIST USER needed)
    let split = this.splitKickAccountsForRoom(roomId);
    if (split.inRoom.length === 0) {
      const candidateRooms = [
        sourceAcc?.activeRoom?.trim() || '',
        ...(sourceAcc ? Array.from(sourceAcc.joinedRooms) : []),
        matchedSquad.activeRoom?.trim() || '',
        ...Array.from(matchedSquad.joinedRooms),
      ].filter(Boolean);
      for (const candRoom of candidateRooms) {
        const candSplit = this.splitKickAccountsForRoom(candRoom);
        if (candSplit.inRoom.length > 0) {
          roomId = this.resolveRoomIdFromActiveSockets(candRoom) || candRoom;
          roomKey = this.getSuicideRoomKey(roomId);
          split = candSplit;
          break;
        }
      }
    }
    if (
      split.inRoom.length === 0 &&
      sourceAcc &&
      sourceAcc !== this.guardAccount &&
      sourceAcc.phase === 'ready' &&
      sourceAcc.udpSocket &&
      sourceAcc.udpSessionId &&
      sourceAcc.sessionKey &&
      !['unknown', 'system'].includes(roomId.trim().toLowerCase()) &&
      this.recordAccountJoinedRoom(sourceAcc, roomId, {
        aliasRoomId: sourceAcc.pendingJoin?.roomId || undefined,
        resolvePendingJoin: true,
        requireNotOnCooldown: true,
      })
    ) {
      split = this.splitKickAccountsForRoom(roomId);
    }

    const hadActiveVote = this.activeEnemyVoteOnSquad.has(squadLower);
    const existingActive = this.activeEnemyVoteOnSquad.get(squadLower);
    const previousVoteExpired = Boolean(existingActive && nowMs >= existingActive.expiresAtMs);

    // Always track active enemy vote targeting this squad member so suicide ONLY hits enemy-targeted squad IDs
    if (!isRetry) {
      this.activeEnemyVoteOnSquad.set(squadLower, {
        username: matchedSquad.username,
        roomId,
        roomKey,
        expiresAtMs: nowMs + Math.max(15_000, Math.min(180_000, durationMs || 60_000)),
      });
    }

    if (!this.voteKickConfig.suicideEnabled) {
      return;
    }

    const dedupKey = `${roomKey}|${squadLower}`;
    const lastSentAt = this.lastAutoSuicideAtByRoomTarget.get(dedupKey) ?? 0;
    // Automatically roll over stale voted state on a brand-new vote round without leaving/entering room
    if (
      !isRetry &&
      (forceNewRound ||
        previousVoteExpired ||
        (!hadActiveVote && nowMs - lastSentAt >= 2_500) ||
        (lastSentAt > 0 && nowMs - lastSentAt >= 20_000))
    ) {
      this.suicideVotedSocketsByRoomTarget.delete(dedupKey);
      this.lastAutoSuicideAtByRoomTarget.delete(dedupKey);
    }

    const maxSuicideTargets = this.getMaxSuicideTargets();
    if (!this.canSuicideTarget(roomKey, squadLower, maxSuicideTargets, roomId)) {
      if (!this.voteKickRun.running && !isRetry) {
        const usedCount = this.getUsedSuicideTargetsForRoom(roomKey, roomId).size;
        this.voteKickRun.lastResult = `Auto suicide dilewati (${matchedSquad.username}): batas maksimal tercapai (${usedCount}/${maxSuicideTargets} target).`;
        this.scheduleEmit();
      }
      return;
    }

    const votedAccIds = this.getOrCreateSuicideVotedSet(dedupKey);
    const curLastSentAt = this.lastAutoSuicideAtByRoomTarget.get(dedupKey) ?? 0;
    if (!isRetry && nowMs - curLastSentAt < 600 && votedAccIds.size > 0) return;

    // Use ONLY ready sockets currently joined in this room (never out-of-room fallback sockets)
    const { inRoom, fallback } = split;
    const eligibleVoters = inRoom.filter(
      (acc) =>
        acc.phase === 'ready' &&
        Boolean(acc.udpSocket) &&
        acc.username.toLowerCase() !== squadLower &&
        !votedAccIds.has(acc.id)
    );

    if (eligibleVoters.length === 0) {
      this.triggerRejoinForMissingDesiredSockets(roomId);
      if (fallback.length > 0 && retryAttempt < 2) {
        this.scheduleAutoSuicideRetry(roomId, matchedSquad.username, durationMs, retryAttempt + 1, sourceAcc);
      } else if (!this.voteKickRun.running && !isRetry && votedAccIds.size === 0 && inRoom.length <= 1) {
        this.voteKickRun.lastResult =
          'Auto suicide dilewati: butuh minimal 2 socket ready di dalam room untuk bantu vote.';
        this.scheduleEmit();
      }
      return;
    }

    let sent = 0;
    let failed = 0;
    const sentAccIds = new Set<string>();
    const resolvedRoomByAcc = new Map<string, string>();
    const resolveRoomCached = (acc: InternalAccount): string => {
      const cached = resolvedRoomByAcc.get(acc.id);
      if (cached) return cached;
      const resolved = this.resolveCanonicalJoinedRoom(acc, roomId);
      resolvedRoomByAcc.set(acc.id, resolved);
      return resolved;
    };

    for (const acc of eligibleVoters) {
      let sendFailed = false;
      try {
        this.sendKickCommand({
          accountId: acc.id,
          accountRef: acc,
          roomId,
          target: matchedSquad.username,
          skipRetry: true,
          skipLog: true,
          skipEmit: true,
          preResolvedRoomId: resolveRoomCached(acc),
          onSendError: () => {
            sendFailed = true;
            failed += 1;
          },
        });
        if (!sendFailed) {
          votedAccIds.add(acc.id);
          sent += 1;
          sentAccIds.add(acc.id);
        }
      } catch {
        failed += 1;
      }
    }

    // Trigger rejoin check AFTER sending immediate in-room Suicide votes to minimize latency
    this.triggerRejoinForMissingDesiredSockets(roomId);

    if (sent > 0) {
      this.lastAutoSuicideAtByRoomTarget.set(dedupKey, nowMs);
      this.recordAutoSuicidedTarget(roomKey, squadLower);
      const usedTotal = this.getUsedSuicideTargetsForRoom(roomKey, roomId).size;
      this.addLog({
        direction: 'send',
        accountId: 'duel-suicide-auto',
        username: `${votedAccIds.size} socket`,
        channel: 'UDP',
        opcode: MIGPY_OPCODES.OP_KICK,
        frameType: 'OP_KICK_SUICIDE_AUTO',
        payload: {
          roomId,
          target: matchedSquad.username,
          sent,
          failed,
          retryAttempt,
          votedSockets: votedAccIds.size,
          inRoomSockets: inRoom.length,
          suicideUsed: usedTotal,
          suicideMax: maxSuicideTargets,
        },
      });
      if (this.voteKickRun.running) {
        this.voteKickRun.sent += sent;
        this.voteKickRun.succeeded += sent;
        this.voteKickRun.failed += failed;
      } else {
        this.voteKickRun.lastResult = `Auto suicide: ${votedAccIds.size} socket bantu vote ${matchedSquad.username} (${usedTotal}/${maxSuicideTargets} target).`;
      }
      // Retry ONLY if some socket failed to send or a missing socket is still rejoining
      if ((failed > 0 || fallback.length > 0) && retryAttempt < 2) {
        this.scheduleAutoSuicideRetry(
          roomId,
          matchedSquad.username,
          durationMs,
          retryAttempt + 1,
          sourceAcc
        );
      }
      this.scheduleEmit();
    } else if (!this.voteKickRun.running && failed > 0) {
      this.voteKickRun.lastResult = `Auto suicide gagal: ${failed} socket gagal kirim vote.`;
      if (retryAttempt < 2) {
        this.scheduleAutoSuicideRetry(
          roomId,
          matchedSquad.username,
          durationMs,
          retryAttempt + 1,
          sourceAcc
        );
      }
      this.scheduleEmit();
    }
  }

  private resolveSuicideTargetUsernames(roomId: string, desiredCountRaw: number): string[] {
    const desiredCount = Math.max(1, Math.min(10, Math.floor(desiredCountRaw || 1)));
    const nowMs = Date.now();
    const resolvedRoom = this.resolveRoomIdFromActiveSockets(roomId) || roomId;
    const roomKey = this.getSuicideRoomKey(resolvedRoom);
    this.pruneStaleAutoSuicidedTargets(roomKey, resolvedRoom);
    const used = this.getUsedSuicideTargetsForRoom(roomKey, resolvedRoom);
    const seen = new Set<string>();
    const out: string[] = [];

    // ONLY suicide own squad usernames that are actually being targeted by enemy vote-kick
    for (const [lower, info] of this.activeEnemyVoteOnSquad.entries()) {
      if (nowMs >= info.expiresAtMs) {
        this.activeEnemyVoteOnSquad.delete(lower);
        continue;
      }
      if (out.length >= desiredCount) break;
      const roomMatches =
        !info.roomKey ||
        !roomKey ||
        info.roomKey === roomKey ||
        Boolean(info.roomId && resolvedRoom && this.roomsLooselyMatch(info.roomId, resolvedRoom));
      if (!roomMatches) continue;
      if (info.roomKey && info.roomKey !== roomKey) {
        const aliasSet = this.autoSuicidedTargetsByRoom.get(info.roomKey);
        if (aliasSet) {
          for (const k of aliasSet) used.add(k);
        }
      }
      if (seen.has(lower)) continue;
      if (!used.has(lower) && used.size >= desiredCount) continue;
      seen.add(lower);
      used.add(lower);
      out.push(info.username);
    }
    return out;
  }

  public async runSuicideVote(override?: {
    roomId?: string;
    count?: number;
  }): Promise<{ sent: number; targets: string[]; accounts: number }> {
    const rawRoomId = (override?.roomId ?? this.voteKickConfig.roomId).trim();
    if (!rawRoomId) throw new Error('Nama ROOM wajib diisi.');
    const roomId = this.resolveRoomIdFromActiveSockets(rawRoomId);
    const roomKey = this.getSuicideRoomKey(roomId);

    this.triggerRejoinForMissingDesiredSockets(roomId);
    const { inRoom } = this.splitKickAccountsForRoom(roomId);
    if (inRoom.length === 0) {
      throw new Error('Belum ada socket ready di dalam room target.');
    }

    const desiredCount = Math.max(
      1,
      Math.min(
        10,
        Math.floor(
          typeof override?.count === 'number' && Number.isFinite(override.count)
            ? override.count
            : this.voteKickConfig.suicideCount ?? 1
        )
      )
    );
    const targets = this.resolveSuicideTargetUsernames(roomId, desiredCount);
    if (targets.length === 0) {
      const usedCount = this.autoSuicidedTargetsByRoom.get(roomKey)?.size ?? 0;
      if (usedCount >= desiredCount) {
        throw new Error(
          `Target suicide sudah mencapai batas maksimal (${usedCount}/${desiredCount}). Reset Kicked atau matikan/nyalakan ulang Suicide untuk reset.`
        );
      }
      throw new Error('Belum ada target squad sendiri yang sedang di-vote kick oleh lawan.');
    }

    let sent = 0;
    let failed = 0;
    const sentAccIds = new Set<string>();
    const resolvedRoomByAcc = new Map<string, string>();
    const resolveRoomCached = (acc: InternalAccount): string => {
      const cached = resolvedRoomByAcc.get(acc.id);
      if (cached) return cached;
      const resolved = this.resolveCanonicalJoinedRoom(acc, roomId);
      resolvedRoomByAcc.set(acc.id, resolved);
      return resolved;
    };

    for (const target of targets) {
      const lowerTarget = target.toLowerCase();
      if (!this.canSuicideTarget(roomKey, lowerTarget, desiredCount, roomId)) continue;
      const dedupKey = `${roomKey}|${lowerTarget}`;
      const votedAccIds = this.getOrCreateSuicideVotedSet(dedupKey);
      let targetSent = 0;
      for (const acc of inRoom) {
        if (acc.phase !== 'ready' || !acc.udpSocket) continue;
        // Skip voting own username or sockets that already voted this target in this round
        if (acc.username.toLowerCase() === lowerTarget || votedAccIds.has(acc.id)) continue;
        let sendFailed = false;
        try {
          this.sendKickCommand({
            accountId: acc.id,
            accountRef: acc,
            roomId,
            target,
            skipRetry: true,
            skipLog: true,
            skipEmit: true,
            preResolvedRoomId: resolveRoomCached(acc),
            onSendError: () => {
              sendFailed = true;
              failed += 1;
            },
          });
          if (!sendFailed) {
            votedAccIds.add(acc.id);
            sent += 1;
            targetSent += 1;
            sentAccIds.add(acc.id);
          }
        } catch {
          failed += 1;
        }
      }
      if (targetSent > 0) {
        this.lastAutoSuicideAtByRoomTarget.set(dedupKey, Date.now());
        this.recordAutoSuicidedTarget(roomKey, lowerTarget);
      }
    }

    if (sent === 0 && inRoom.length === 1) {
      throw new Error('Butuh minimal 2 socket ready di dalam room agar akun lain bisa bantu vote target suicide.');
    }
    if (sent === 0 && failed > 0) {
      throw new Error(`Gagal mengirim ${failed} vote Suicide dari socket room.`);
    }

    const usedCount = this.autoSuicidedTargetsByRoom.get(roomKey)?.size ?? targets.length;
    this.addLog({
      direction: 'send',
      accountId: 'duel-suicide',
      username: `${sent} socket`,
      channel: 'UDP',
      opcode: MIGPY_OPCODES.OP_KICK,
      frameType: 'OP_KICK_SUICIDE',
      payload: {
        roomId,
        count: desiredCount,
        targets,
        sent,
        failed,
        sentAccounts: sentAccIds.size,
        inRoomAccounts: inRoom.length,
        suicideUsed: usedCount,
        suicideMax: desiredCount,
      },
    });

    if (!this.voteKickRun.running) {
      this.voteKickRun.lastResult = `Suicide: ${sent} socket bantu vote ${targets.join(', ')} (${usedCount}/${desiredCount} target).`;
    } else {
      this.voteKickRun.sent += sent;
      this.voteKickRun.succeeded += sent;
      this.voteKickRun.failed += failed;
    }
    this.scheduleEmit();
    return { sent, targets, accounts: sentAccIds.size };
  }

  public async runVoteKick(
    override?: Partial<VoteKickConfig>,
    options?: { skipStartDelay?: boolean; skipWhenEmpty?: boolean }
  ): Promise<{ sent: number }> {
    if (this.voteKickRun.running) throw new Error('Proses KICK ALL masih berjalan.');
    if (override) this.updateVoteKickConfig(override);

    const rawRoomId = this.voteKickConfig.roomId.trim();
    if (!rawRoomId) throw new Error('Nama ROOM wajib diisi.');
    const roomId = this.resolveRoomIdFromActiveSockets(rawRoomId);

    const initialAccounts = this.getActiveKickAccountsForRoom(roomId);
    if (initialAccounts.length === 0) {
      throw new Error('Socket Ready: 0. Login dan pastikan koneksi UDP berhasil.');
    }
    const skipPreShotOverhead = Boolean(options?.skipStartDelay);
    for (const acc of initialAccounts) {
      if (acc.cachedRoutingToken && !this.roomsLooselyMatch(acc.cachedRoutingToken.roomId, roomId)) {
        this.invalidateRoutingToken(acc);
      }
      if (!skipPreShotOverhead) {
        void this.ensureAccountSessionFresh(acc);
      }
    }
    if (!skipPreShotOverhead) {
      // Non-blocking ping refresh only when not firing an immediate zero-delay opening wave
      this.maybeAutoPingRoom(roomId, 3_000);
    }

    const collectEligibleTargets = (selfSet: Set<string>): string[] => {
      const whitelistSet = new Set(this.voteKickConfig.whitelist.map((w) => w.toLowerCase()));
      const suicideOn = Boolean(this.voteKickConfig.suicideEnabled);
      const suicideCount = Math.max(1, Math.min(10, Math.floor(this.voteKickConfig.suicideCount ?? 1)));
      const autoSuicideTargets = suicideOn
        ? this.resolveSuicideTargetUsernames(roomId, suicideCount)
        : [];
      const seen = new Set<string>();
      const out: string[] = [];
      for (const rawT of this.voteKickConfig.targets) {
        const clean = rawT.trim();
        const lower = clean.toLowerCase();
        if (!clean || seen.has(lower) || whitelistSet.has(lower) || selfSet.has(lower)) continue;
        seen.add(lower);
        out.push(clean);
        if (out.length >= MAX_TARGET_LIST) break;
      }
      for (const rawS of autoSuicideTargets) {
        const clean = rawS.trim();
        const lower = clean.toLowerCase();
        if (!clean || seen.has(lower)) continue;
        seen.add(lower);
        out.push(clean);
      }
      return out;
    };

    const selfSet = new Set(Array.from(this.accounts.values()).map((a) => a.username.toLowerCase()));
    const eligibleTargets = collectEligibleTargets(selfSet);
    if (eligibleTargets.length === 0) {
      if (options?.skipWhenEmpty) {
        this.voteKickRun.lastResult =
          'Auto KickAll dilewati: belum ada TARGET aktif (tap user di daftar USER atau tunggu vote lawan).';
        this.scheduleFastEmit(16);
        return { sent: 0 };
      }
      throw new Error('Daftar TARGET kosong (tap user di daftar USER atau aktifkan Suicide).');
    }
    const rawTargets = eligibleTargets.filter((t) => !this.isTargetKicked(t));
    if (rawTargets.length === 0) {
      if (options?.skipWhenEmpty) {
        this.voteKickRun.lastResult =
          'Auto KickAll dilewati: semua target yang dipilih sudah ditandai KICKED.';
        this.scheduleFastEmit(16);
        return { sent: 0 };
      }
      throw new Error(
        'Semua target yang dipilih sudah ditandai KICKED. Klik Reset Kicked atau pilih target lain.'
      );
    }

    const loops = Math.max(1, this.voteKickConfig.loopCount);
    const delaySocketMs = Math.max(0, this.voteKickConfig.delaySocketMs ?? 0);
    const isAutoLoop = () => Boolean(this.voteKickConfig.autoKickLoop);
    const isAutoDelay = () => Boolean(this.voteKickConfig.autoDelay);
    const startDelayMs = options?.skipStartDelay ? 0 : Math.max(0, this.voteKickConfig.timerKickAllMs);
    const kickSyncAtStart = this.getKickSyncMetrics(roomId);
    const startWait = options?.skipStartDelay
      ? { effectiveMs: 0, leadMs: 0 }
      : this.computeLatencyAlignedWaitMs(startDelayMs, roomId, {
          mode: 'countdown',
          sync: kickSyncAtStart,
        });
    const effectiveStartLeadMs = startWait.leadMs;
    const effectiveStartDelayMs = Math.max(0, Math.round(startWait.effectiveMs));

    const myRunId = ++this.voteKickRunId;
    const myVerifyEpoch = this.duelVerifyEpoch;
    this.cancelVoteKick = false;
    this.voteKickRunServerError = null;
    this.adaptiveWavePenaltyMs = 0;
    this.adaptiveThrottleHitsInLoop = 0;
    this.kickCooldownUntilByAcc.clear();
    this.kickThrottleStreakByAcc.clear();
    this.kickThrottleAccIdsInBurst.clear();
    this.kickSkipTargetUntilByAcc.clear();
    for (const acc of initialAccounts) {
      acc.lastKickTargetAmbiguousUntilMs = undefined;
    }
    const isDuelCancelled = () =>
      this.cancelVoteKick || this.destroyed || this.voteKickRunId !== myRunId;

    this.voteKickRun = {
      running: true,
      sent: 0,
      succeeded: 0,
      failed: 0,
      currentLoop: effectiveStartDelayMs > 0 ? 0 : 1,
      totalLoops: isAutoLoop() ? 0 : loops,
      startedAt: nowIso(),
      lastResult:
        effectiveStartDelayMs > 0
          ? effectiveStartDelayMs !== startDelayMs
            ? `Menunggu ${effectiveStartDelayMs}ms (timer ${startDelayMs}ms - lead ${effectiveStartLeadMs}ms) sebelum KICK ALL (${isAutoLoop() ? 'AUTO' : `${loops} loop`})...`
            : `Menunggu timer ${effectiveStartDelayMs}ms sebelum KICK ALL (${isAutoLoop() ? 'AUTO' : `${loops} loop`})...`
          : `Menjalankan OP_KICK (${isAutoLoop() ? 'AUTO sampai target habis' : `${loops} loop`})...`,
    };
    if (effectiveStartDelayMs > 0) {
      this.emitNow();
    } else {
      // Never block the opening OP_KICK wave with synchronous full-snapshot JSON serialization
      this.scheduleFastEmit(25);
    }

    try {
      // TIMER KICKALL (MS): compensated by active one-way RTT + jitter lead so burst lands on time
      if (effectiveStartDelayMs > 0) {
        await waitPreciseMs(effectiveStartDelayMs, isDuelCancelled);
      }

      // LOOP = pengulangan putaran kick (atau otomatis sampai list target habis jika autoKickLoop ON)
      let allCompletedByKick = false;
      let abortedNoSockets = false;
      let latestTargets = rawTargets;
      const suicidedInRun = new Set<string>();
      const kickBodyCache = new Map<string, Buffer>();
      const lowerUsernameByAcc = new Map<string, string>();
      const resolvedRoomByAcc = new Map<string, string>();
      const kickRoomKey = this.getSuicideRoomKey(roomId);
      let lastBurstEmitPerfMs = getPerfNow();
      let lastBurstLogPerfMs = 0;
      let deferredFreshSessionDone = !skipPreShotOverhead;
      let lastRejoinCheckPerfMs = 0;
      let lastPingProbePerfMs = getPerfNow();
      let prevBurstLeadMs: number = kickSyncAtStart.leadMs ?? kickSyncAtStart.oneWayMs;
      let lastGapAdjustMs = 0;
      let lastAutoDelayMs = 0;
      let cleanBurstStreak = 0;
      let learnedFloorMs = 0;
      let floorHoldBursts = 0;
      let burstNextAnchorNs: bigint | null = null;
      const countCoolingSockets = (nowMs: number): number => {
        let count = 0;
        for (const until of this.kickCooldownUntilByAcc.values()) {
          if (until > nowMs) count += 1;
        }
        return count;
      };
      const getLowerUsername = (acc: InternalAccount): string => {
        let lower = lowerUsernameByAcc.get(acc.id);
        if (lower === undefined) {
          lower = acc.username.toLowerCase();
          lowerUsernameByAcc.set(acc.id, lower);
        }
        return lower;
      };
      const getCachedKickBody = (
        resolvedRoom: string,
        initiator: string,
        target: string
      ): Buffer => {
        const key = `${resolvedRoom}\0${initiator}\0${target}`;
        let cached = kickBodyCache.get(key);
        if (!cached) {
          cached = encodeKickCommandBody({ roomId: resolvedRoom, initiator, target });
          kickBodyCache.set(key, cached);
        }
        return cached;
      };

      for (let loop = 1; isAutoLoop() || loop <= loops; loop++) {
        if (isDuelCancelled()) break;
        const loopStartPerfMs = getPerfNow();
        const waveNowMs = Date.now();
        const waveTimestampSec = Math.floor(waveNowMs / 1000);
        const liveSelfSet = new Set(Array.from(this.accounts.values()).map((a) => getLowerUsername(a)));
        const liveTargets = collectEligibleTargets(liveSelfSet).filter((t) => !this.isTargetKicked(t));
        if (liveTargets.length === 0) {
          allCompletedByKick = true;
          break;
        }
        const activeTargetsSource = liveTargets;
        latestTargets = activeTargetsSource;
        const activeLoopTargets = activeTargetsSource.filter(
          (t) => t.trim().length > 0 && !this.isTargetKicked(t)
        );
        const areAllEnemiesKicked = (list: string[]): boolean => {
          const enemies = list.filter((t) => !liveSelfSet.has(t.toLowerCase()));
          if (enemies.length === 0) return false;
          return enemies.every((t) => this.isTargetKicked(t));
        };
        const hasPendingSuicideTarget = (list: string[], inRoomCount: number): boolean => {
          if (!this.voteKickConfig.suicideEnabled || inRoomCount < 2) return false;
          return list.some((t) => {
            const lower = t.trim().toLowerCase();
            if (!lower || !liveSelfSet.has(lower)) return false;
            if (!this.canSuicideTarget(kickRoomKey, lower, undefined, roomId)) return false;
            const votedSet = this.suicideVotedSocketsByRoomTarget.get(`${kickRoomKey}|${lower}`);
            return !suicidedInRun.has(lower) || (votedSet?.size ?? 0) < inRoomCount - 1;
          });
        };
        const isLoopDoneByKick = (list: string[], inRoomCount: number): boolean => {
          if (!areAllEnemiesKicked(list)) return false;
          const refreshed = collectEligibleTargets(liveSelfSet).filter((t) => !this.isTargetKicked(t));
          return !hasPendingSuicideTarget(refreshed.length > 0 ? refreshed : list, inRoomCount);
        };
        if (activeLoopTargets.length === 0) {
          allCompletedByKick = true;
          break;
        }
        if (!deferredFreshSessionDone && loop >= 2) {
          deferredFreshSessionDone = true;
          for (const acc of initialAccounts) {
            void this.ensureAccountSessionFresh(acc);
          }
        }
        if (loop >= 2 && loopStartPerfMs - lastRejoinCheckPerfMs >= 500) {
          lastRejoinCheckPerfMs = loopStartPerfMs;
          this.triggerRejoinForMissingDesiredSockets(roomId);
        }
        if (loop >= 2 && loopStartPerfMs - lastPingProbePerfMs >= 1_500) {
          lastPingProbePerfMs = loopStartPerfMs;
          this.maybeAutoPingRoom(roomId, 1_500);
        }
        const { inRoom: loopInRoom, fallback: loopFallback } = this.splitKickAccountsForRoom(roomId);
        const totalInRoom = loopInRoom.length;
        const totalFallback = loopFallback.length;
        const loopTotalAccounts = totalInRoom + totalFallback;
        if (loopTotalAccounts === 0) {
          abortedNoSockets = true;
          break;
        }
        if (isLoopDoneByKick(activeTargetsSource, totalInRoom)) {
          allCompletedByKick = true;
          break;
        }
        this.voteKickRun.currentLoop = loop;
        this.voteKickRun.totalLoops = isAutoLoop() ? 0 : loops;
        const liveAutoTag = isAutoDelay()
          ? (() => {
              const cooling = countCoolingSockets(waveNowMs);
              const parts = [`Auto ${lastAutoDelayMs}ms`];
              if (learnedFloorMs > 0) parts.push(`floor ${learnedFloorMs}ms`);
              if (cooling > 0) parts.push(`${cooling}s cd`);
              return ` · ${parts.join(' · ')}`;
            })()
          : '';
        this.voteKickRun.lastResult = isAutoLoop()
          ? `Auto Loop #${loop}${liveAutoTag}...`
          : `Putaran ${loop}/${loops}${liveAutoTag}...`;
        if (loopStartPerfMs - lastBurstEmitPerfMs >= 180) {
          lastBurstEmitPerfMs = loopStartPerfMs;
          this.scheduleFastEmit(40);
        }

        const baseOrderedTargets = orderTargets(activeLoopTargets, this.voteKickConfig.targetOrder);
        // Keep own-squad Suicide protection ahead of Burst enemy passes
        const suicidePriorityTargets = baseOrderedTargets.filter((t) =>
          liveSelfSet.has(t.trim().toLowerCase())
        );
        const enemyOrderedTargets = baseOrderedTargets.filter(
          (t) => !liveSelfSet.has(t.trim().toLowerCase())
        );
        const orderedTargets =
          suicidePriorityTargets.length > 0
            ? [...suicidePriorityTargets, ...enemyOrderedTargets]
            : baseOrderedTargets;
        const resolveAccRoomCached = (acc: InternalAccount): string => {
          const cached = resolvedRoomByAcc.get(acc.id);
          if (cached && acc.activeRoom && this.roomsLooselyMatch(cached, acc.activeRoom)) {
            return cached;
          }
          const resolved = this.resolveCanonicalJoinedRoom(acc, roomId);
          resolvedRoomByAcc.set(acc.id, resolved);
          return resolved;
        };
        const loopSentAccIds = new Set<string>();
        const dispatchBurstKick = (
          acc: InternalAccount,
          target: string,
          skipTargetGuard = false
        ): boolean => {
          const cleanTarget = skipTargetGuard ? target : target.trim();
          const lowerTarget = cleanTarget.toLowerCase();
          if (!skipTargetGuard && (!cleanTarget || this.isTargetKicked(cleanTarget))) {
            return false;
          }
          // Never send a packet where an account votes its own username
          if (getLowerUsername(acc) === lowerTarget) {
            return false;
          }
          const isSuicideTarget = liveSelfSet.has(lowerTarget);
          let suicideVotedSet: Set<string> | null = null;
          if (isSuicideTarget) {
            // Only ready sockets actually joined in this room may help vote a squad suicide target
            if (!this.findMatchingJoinedRoom(acc, roomId)) return false;
            if (!this.canSuicideTarget(kickRoomKey, lowerTarget, undefined, roomId)) return false;
            suicideVotedSet = this.getOrCreateSuicideVotedSet(`${kickRoomKey}|${lowerTarget}`);
            // Never cast a duplicate vote from the same socket in the same enemy vote round
            if (suicideVotedSet.has(acc.id)) return false;
          } else if (isAutoDelay()) {
            const pairSkipUntil = this.kickSkipTargetUntilByAcc.get(`${acc.id}|${lowerTarget}`) ?? 0;
            if (pairSkipUntil > waveNowMs) return false;
          }
          const resolvedRoom = resolveAccRoomCached(acc);
          const initiator = acc.userId || acc.username;
          const preEncodedBody = getCachedKickBody(resolvedRoom, initiator, cleanTarget);
          this.sendKickCommand({
            accountId: acc.id,
            accountRef: acc,
            roomId,
            target: cleanTarget,
            skipRetry: true,
            skipLog: true,
            skipEmit: true,
            preResolvedRoomId: resolvedRoom,
            preEncodedBody,
            timestampSec: waveTimestampSec,
            nowMs: waveNowMs,
          });
          if (isSuicideTarget) {
            suicideVotedSet?.add(acc.id);
            this.lastAutoSuicideAtByRoomTarget.set(`${kickRoomKey}|${lowerTarget}`, waveNowMs);
            this.recordAutoSuicidedTarget(kickRoomKey, lowerTarget);
            suicidedInRun.add(lowerTarget);
          }
          loopSentAccIds.add(acc.id);
          this.voteKickRun.sent += 1;
          this.voteKickRun.succeeded += 1;
          return true;
        };
        const loopSentStart = this.voteKickRun.sent;
        const loopFailedStart = this.voteKickRun.failed;
        // Clear any leftover manual retry timers before starting each controlled loop
        for (let i = 0; i < totalInRoom; i++) {
          this.clearPendingKickRetry(loopInRoom[i]);
        }
        for (let i = 0; i < totalFallback; i++) {
          this.clearPendingKickRetry(loopFallback[i]);
        }
        const loopSync = this.getKickSyncMetrics(roomId);
        const leadByAccId = new Map<string, number>();
        for (const a of loopInRoom) leadByAccId.set(a.id, this.getAccountKickLeadMs(a, loopSync));
        for (const a of loopFallback) leadByAccId.set(a.id, this.getAccountKickLeadMs(a, loopSync));
        const allLoopLeadValues = Array.from(leadByAccId.values());
        const maxSocketLeadMs = allLoopLeadValues.length > 0 ? Math.max(...allLoopLeadValues) : 0;
        const minSocketLeadMs = allLoopLeadValues.length > 0 ? Math.min(...allLoopLeadValues) : 0;
        const leadSpreadMs = Math.max(0, maxSocketLeadMs - minSocketLeadMs);
        const hasLatencySpread = leadSpreadMs > 0;
        const compareByNetworkPriority = (a: InternalAccount, b: InternalAccount): number => {
          const leadDiff = (leadByAccId.get(b.id) ?? 0) - (leadByAccId.get(a.id) ?? 0);
          if (leadDiff !== 0) return leadDiff;
          const jitterDiff = (b.jitterMs ?? 0) - (a.jitterMs ?? 0);
          if (jitterDiff !== 0) return jitterDiff;
          return (b.latencyMs ?? b.rttAvgMs ?? 0) - (a.latencyMs ?? a.rttAvgMs ?? 0);
        };
        // Slowest / highest-jitter sockets always leave first so packets converge at the server
        loopInRoom.sort(compareByNetworkPriority);
        loopFallback.sort(compareByNetworkPriority);

        const getRotatedSlotAccount = (inShift: number, fbShift: number, idx: number): InternalAccount => {
          if (hasLatencySpread && delaySocketMs <= 0) {
            if (idx < totalInRoom) return loopInRoom[idx];
            return loopFallback[idx - totalInRoom];
          }
          if (idx < totalInRoom) {
            return loopInRoom[(idx + inShift) % totalInRoom];
          }
          return loopFallback[(idx - totalInRoom + fbShift) % totalFallback];
        };
        const fireAlignedTargetBurst = async (
          target: string,
          inShift: number,
          fbShift: number,
          alignEnabled: boolean,
          stopCheck: () => boolean,
          onSent?: () => void
        ): Promise<boolean> => {
          const orderedSockets: InternalAccount[] = [];
          for (let sockIdx = 0; sockIdx < loopTotalAccounts; sockIdx++) {
            const acc = getRotatedSlotAccount(inShift, fbShift, sockIdx);
            if (acc.phase !== 'ready' || !acc.udpSocket) continue;
            orderedSockets.push(acc);
          }
          if (orderedSockets.length === 0) return false;
          let sentAny = false;

          if (!isAutoDelay() && delaySocketMs > 0) {
            let pairSentCount = 0;
            for (let i = 0; i < orderedSockets.length; i++) {
              if (stopCheck()) break;
              const acc = orderedSockets[i];
              if (acc.phase !== 'ready' || !acc.udpSocket) continue;
              let dispatched = false;
              try {
                if (dispatchBurstKick(acc, target)) {
                  dispatched = true;
                  pairSentCount += 1;
                  sentAny = true;
                  onSent?.();
                }
              } catch {
                this.voteKickRun.failed += 1;
              }
              if (dispatched && pairSentCount >= 2 && i < orderedSockets.length - 1 && !stopCheck()) {
                pairSentCount = 0;
                const nextAcc = orderedSockets[i + 1];
                const sockGap = this.computeLatencyAlignedWaitMs(delaySocketMs, roomId, {
                  mode: 'gap',
                  fromAcc: acc,
                  toAcc: nextAcc,
                  sync: loopSync,
                });
                if (sockGap.effectiveMs > 0) {
                  await waitPreciseMs(sockGap.effectiveMs, stopCheck);
                }
              }
            }
            return sentAny;
          }

          for (const acc of orderedSockets) {
            if (stopCheck() || acc.phase !== 'ready' || !acc.udpSocket) break;
            try {
              if (dispatchBurstKick(acc, target)) {
                sentAny = true;
                onSent?.();
              }
            } catch {
              this.voteKickRun.failed += 1;
            }
          }
          return sentAny;
        };
        const computeShifts = (offset: number): [number, number] => [
          totalInRoom > 0 ? ((offset % totalInRoom) + totalInRoom) % totalInRoom : 0,
          totalFallback > 0 ? ((offset % totalFallback) + totalFallback) % totalFallback : 0,
        ];
        let sentTargetSlots = 0;

        {
          const pendingSuicideWave = suicidePriorityTargets.filter((t) => !this.isTargetKicked(t));
          const pendingEnemyWave = enemyOrderedTargets.filter((t) => !this.isTargetKicked(t));
          let sentAnyGlobalWave = false;

          // Keep own-squad Suicide protection ahead of staggered micro-waves
          for (let sIdx = 0; sIdx < pendingSuicideWave.length; sIdx++) {
            if (isDuelCancelled()) break;
            const target = pendingSuicideWave[sIdx];
            if (this.isTargetKicked(target)) continue;
            const [inShift, fbShift] = computeShifts(loop + sIdx - 1);
            const sentSuicide = await fireAlignedTargetBurst(
              target,
              inShift,
              fbShift,
              isAutoDelay() || delaySocketMs <= 0,
              () => isDuelCancelled() || this.isTargetKicked(target),
              () => {
                sentAnyGlobalWave = true;
              }
            );
            if (sentSuicide) sentTargetSlots += 1;
            if (isLoopDoneByKick(activeTargetsSource, totalInRoom)) {
              allCompletedByKick = true;
              break;
            }
          }

          const pendingEnemyTargets = enemyOrderedTargets.filter((t) => !this.isTargetKicked(t));
          const enemyCount = pendingEnemyTargets.length;
          const stopRound = () =>
            isDuelCancelled() || isLoopDoneByKick(activeTargetsSource, totalInRoom);

          {
            // Burst mode: prioritize ONLY confirmed inRoom sockets so unconfirmed fallback sockets
            // never waste bandwidth or trigger NOT_IN_ROOM errors (fallback only if 0 confirmed).
            const burstPool = totalInRoom > 0 ? loopInRoom : loopFallback;
            const burstSockets = burstPool.filter(
              (acc) => acc.phase === 'ready' && Boolean(acc.udpSocket)
            );
            if (enemyCount === 0) {
              if (!sentAnyGlobalWave) {
                allCompletedByKick = true;
              }
            } else if (burstSockets.length === 0) {
              if (!sentAnyGlobalWave) abortedNoSockets = true;
            } else {
              for (let tIdx = 0; tIdx < enemyCount; tIdx++) {
                if (stopRound()) break;
                const target = pendingEnemyTargets[tIdx];
                if (!target || this.isTargetKicked(target)) continue;

                const autoDelayActive = isAutoDelay();
                const targetNowMs = Date.now();
                let sentAnyInTarget = false;
                let sendFailuresInTarget = 0;
                let sendErrBefore = 0;
                for (let k = 0; k < burstSockets.length; k++) {
                  sendErrBefore += burstSockets[k].udpSendErrors ?? 0;
                }
                let deferredSocket: InternalAccount | null = null;
                let soonestCooldownUntil = Infinity;
                for (let sIdx = 0; sIdx < burstSockets.length; sIdx++) {
                  if (isDuelCancelled() || this.isTargetKicked(target)) break;
                  const acc = burstSockets[sIdx];
                  if (acc.phase !== 'ready' || !acc.udpSocket) continue;
                  if (autoDelayActive) {
                    const accCooldownUntil = this.kickCooldownUntilByAcc.get(acc.id) ?? 0;
                    if (accCooldownUntil > targetNowMs) {
                      if (accCooldownUntil < soonestCooldownUntil) {
                        soonestCooldownUntil = accCooldownUntil;
                        deferredSocket = acc;
                      }
                      continue;
                    }
                    const prevStreak = this.kickThrottleStreakByAcc.get(acc.id) ?? 0;
                    if (prevStreak > 0 && accCooldownUntil > 0 && accCooldownUntil <= targetNowMs) {
                      this.kickThrottleStreakByAcc.set(acc.id, prevStreak - 1);
                      this.kickCooldownUntilByAcc.delete(acc.id);
                    }
                  }
                  try {
                    if (dispatchBurstKick(acc, target, true)) {
                      sentAnyInTarget = true;
                      sentAnyGlobalWave = true;
                    }
                  } catch {
                    this.voteKickRun.failed += 1;
                    sendFailuresInTarget += 1;
                  }
                }
                // Fallback: never leave the entire target silent if every socket is cooling down
                if (!sentAnyInTarget && deferredSocket && !isDuelCancelled() && !this.isTargetKicked(target)) {
                  if (deferredSocket.phase === 'ready' && deferredSocket.udpSocket) {
                    try {
                      if (dispatchBurstKick(deferredSocket, target, true)) {
                        sentAnyInTarget = true;
                        sentAnyGlobalWave = true;
                      }
                    } catch {
                      this.voteKickRun.failed += 1;
                      sendFailuresInTarget += 1;
                    }
                  }
                }
                let sendErrAfter = 0;
                for (let k = 0; k < burstSockets.length; k++) {
                  sendErrAfter += burstSockets[k].udpSendErrors ?? 0;
                }
                if (sendErrAfter > sendErrBefore && !isDuelCancelled()) {
                  // Kernel UDP send buffer signaled backpressure/drop — brief drain pause
                  await waitPreciseMs(2, stopRound);
                }
                if (sentAnyInTarget) sentTargetSlots += 1;
                const postTargetPerfMs = getPerfNow();
                if (postTargetPerfMs - lastBurstEmitPerfMs >= 180) {
                  lastBurstEmitPerfMs = postTargetPerfMs;
                  this.scheduleFastEmit(40);
                }

                if (autoDelayActive) {
                  const distinctThrottled = this.kickThrottleAccIdsInBurst.size;
                  const hits = this.adaptiveThrottleHitsInLoop;
                  this.kickThrottleAccIdsInBurst.clear();
                  this.adaptiveThrottleHitsInLoop = 0;
                  const sendFailSpike =
                    sendFailuresInTarget >= 2 ||
                    (burstSockets.length > 0 && sendFailuresInTarget >= Math.ceil(burstSockets.length / 2));
                  // Only raise global delay on multi-socket/room-wide throttle or send-error spikes.
                  // Single-socket throttles stay isolated to that socket's own cooldown!
                  const roomWidePressure = distinctThrottled >= 2 || sendFailSpike || (burstSockets.length <= 1 && hits > 0);
                  if (roomWidePressure) {
                    const pressure = Math.max(1, distinctThrottled, sendFailSpike ? 1 : 0);
                    const penaltyStep =
                      this.adaptiveWavePenaltyMs === 0
                        ? Math.min(2, pressure)
                        : Math.min(6, pressure * 2);
                    this.adaptiveWavePenaltyMs = Math.min(30, this.adaptiveWavePenaltyMs + penaltyStep);
                    learnedFloorMs = Math.max(learnedFloorMs, Math.min(20, this.adaptiveWavePenaltyMs));
                    floorHoldBursts = 6;
                    cleanBurstStreak = 0;
                  } else if (hits === 0) {
                    if (floorHoldBursts > 0) {
                      floorHoldBursts -= 1;
                    } else {
                      cleanBurstStreak += 1;
                      if (this.adaptiveWavePenaltyMs > 0 && cleanBurstStreak >= 2) {
                        const decay = Math.max(1, Math.ceil(this.adaptiveWavePenaltyMs * 0.5));
                        this.adaptiveWavePenaltyMs = Math.max(0, this.adaptiveWavePenaltyMs - decay);
                        learnedFloorMs = Math.min(learnedFloorMs, this.adaptiveWavePenaltyMs);
                        cleanBurstStreak = 0;
                      }
                    }
                  }
                  lastAutoDelayMs = Math.min(30, Math.max(0, this.adaptiveWavePenaltyMs));
                } else {
                  this.adaptiveThrottleHitsInLoop = 0;
                  this.kickThrottleAccIdsInBurst.clear();
                  this.adaptiveWavePenaltyMs = 0;
                  cleanBurstStreak = 0;
                  learnedFloorMs = 0;
                  floorHoldBursts = 0;
                }

                if (
                  !sentAnyInTarget &&
                  !sentAnyGlobalWave &&
                  this.getActiveKickAccountsForRoom(roomId).length === 0
                ) {
                  abortedNoSockets = true;
                  break;
                }

                if (isLoopDoneByKick(activeTargetsSource, totalInRoom)) {
                  allCompletedByKick = true;
                  break;
                }

                const hasNextTargetOrLoop = tIdx < enemyCount - 1 || isAutoLoop() || loop < loops;
                const targetGapMs = autoDelayActive ? lastAutoDelayMs : delaySocketMs;
                if (sentAnyInTarget && hasNextTargetOrLoop && targetGapMs > 0 && !isDuelCancelled()) {
                  const kickGap = this.computeLatencyAlignedWaitMs(targetGapMs, roomId, {
                    mode: 'gap',
                    prevLeadMs: prevBurstLeadMs,
                    sync: loopSync,
                  });
                  prevBurstLeadMs = kickGap.leadMs;
                  lastGapAdjustMs = kickGap.adjustmentMs;
                  if (kickGap.effectiveMs > 0) {
                    const stepNs = BigInt(Math.max(1, Math.round(kickGap.effectiveMs * 1_000_000)));
                    const nowNs = process.hrtime.bigint();
                    const anchorStartNs: bigint =
                      burstNextAnchorNs !== null && nowNs - burstNextAnchorNs <= stepNs
                        ? burstNextAnchorNs
                        : nowNs;
                    await waitPreciseMs(kickGap.effectiveMs, stopRound, anchorStartNs);
                    burstNextAnchorNs = anchorStartNs + stepNs;
                  } else {
                    burstNextAnchorNs = null;
                  }
                } else {
                  burstNextAnchorNs = null;
                  if (
                    sentAnyInTarget &&
                    burstSockets.length >= 6 &&
                    tIdx < enemyCount - 1 &&
                    !isDuelCancelled()
                  ) {
                    // Micro-pace large zero-delay multi-target bursts so OS/NIC UDP queue never overflows in one tick
                    await new Promise<void>((resolve) => setImmediate(resolve));
                  }
                }
              }
            }
          }
          if (!sentAnyGlobalWave && !allCompletedByKick && !abortedNoSockets && !isDuelCancelled()) {
            const hasRemainingTarget = pendingEnemyTargets.some((t) => !this.isTargetKicked(t));
            if (!hasRemainingTarget) {
              allCompletedByKick = true;
            }
          }
          if (allCompletedByKick || abortedNoSockets) break;
        }
        const finalLoopSentCount = this.voteKickRun.sent - loopSentStart;
        const finalLoopFailedCount = this.voteKickRun.failed - loopFailedStart;
        const shouldLogBurst =
          loop === 1 ||
          allCompletedByKick ||
          abortedNoSockets ||
          isDuelCancelled() ||
          (!isAutoLoop() && loop >= loops) ||
          loopStartPerfMs - lastBurstLogPerfMs >= 250;
        if ((finalLoopSentCount > 0 || finalLoopFailedCount > 0) && shouldLogBurst) {
          lastBurstLogPerfMs = loopStartPerfMs;
          const missingUsernames: string[] = [];
          for (let i = 0; i < totalInRoom; i++) {
            if (!loopSentAccIds.has(loopInRoom[i].id)) missingUsernames.push(loopInRoom[i].username);
          }
          if (totalInRoom === 0) {
            for (let i = 0; i < totalFallback; i++) {
              if (!loopSentAccIds.has(loopFallback[i].id)) missingUsernames.push(loopFallback[i].username);
            }
          }
          this.addLog({
            direction: 'send',
            accountId: 'duel-burst',
            username: `${finalLoopSentCount} paket`,
            channel: 'UDP',
            opcode: MIGPY_OPCODES.OP_KICK,
            frameType: 'OP_KICK_BURST',
            payload: {
              roomId,
              method: this.voteKickConfig.kickMethod,
              loop,
              sent: finalLoopSentCount,
              failed: finalLoopFailedCount,
              sentAccounts: loopSentAccIds.size,
              readyAccounts: loopTotalAccounts,
              inRoomAccounts: totalInRoom,
              syncRttMs: loopSync.rttMs,
              syncMinRttMs: loopSync.minRttMs,
              syncJitterMs: loopSync.jitterMs,
              syncSkewMs: loopSync.skewMs,
              syncOneWayMs: loopSync.oneWayMs,
              syncLeadMs: loopSync.leadMs ?? loopSync.oneWayMs,
              syncGapAdjustMs: lastGapAdjustMs,
              leadSpreadMs,
              ...(isAutoDelay()
                ? {
                    autoDelay: true,
                    autoDelayMs: lastAutoDelayMs,
                    adaptivePenaltyMs: this.adaptiveWavePenaltyMs,
                  }
                : {}),
              ...(startDelayMs > 0 ? { effectiveStartDelayMs } : {}),
              ...(missingUsernames.length > 0 ? { missingUsernames: missingUsernames.slice(0, 10) } : {}),
              targets: orderedTargets.length,
            },
          });
        }
        // Yield once per loop so incoming UDP packets/stop requests stay responsive
        if (
          (isAutoLoop() || loop < loops) &&
          !isDuelCancelled() &&
          !isLoopDoneByKick(activeTargetsSource, totalInRoom)
        ) {
          if (
            isAutoLoop() &&
            !activeTargetsSource.some((t) => !liveSelfSet.has(t.toLowerCase())) &&
            !hasPendingSuicideTarget(activeTargetsSource, totalInRoom)
          ) {
            allCompletedByKick = true;
            break;
          }
          await new Promise<void>((resolve) => setImmediate(resolve));
        }
      }

      if (this.voteKickRunId === myRunId) {
        const finalSync = this.getKickSyncMetrics(roomId);
        const finalLead = finalSync.leadMs ?? finalSync.oneWayMs;
        const syncTagParts: string[] = [];
        if (finalLead > 0) syncTagParts.push(`Lead ${finalLead}ms`);
        if (finalSync.rttMs !== null && finalSync.rttMs > 0) {
          syncTagParts.push(
            `RTT ${finalSync.rttMs}${finalSync.jitterMs ? `±${finalSync.jitterMs}` : ''}ms`
          );
        }
        if (finalSync.skewSamples > 0 && finalSync.skewMs !== 0) {
          syncTagParts.push(`Skew ${finalSync.skewMs > 0 ? '+' : ''}${finalSync.skewMs}ms`);
        }
        const autoDelayTag = isAutoDelay()
          ? (() => {
              const cooling = countCoolingSockets(Date.now());
              const parts = [`Auto ${lastAutoDelayMs}ms`];
              if (learnedFloorMs > 0) parts.push(`floor ${learnedFloorMs}ms`);
              if (cooling > 0) parts.push(`${cooling}s cd`);
              return ` [${parts.join(' · ')}]`;
            })()
          : '';
        const adaptiveTag =
          this.adaptiveWavePenaltyMs > 0 ? ` [Adaptive +${this.adaptiveWavePenaltyMs}ms]` : '';
        const syncTag =
          syncTagParts.length > 0 ? ` [${syncTagParts.join(' · ')}]` : '';
        this.voteKickRun.lastResult = this.cancelVoteKick
          ? `Dihentikan (${this.voteKickRun.sent} kick terkirim, loop ${this.voteKickRun.currentLoop}/${isAutoLoop() ? '∞' : loops})${autoDelayTag}${adaptiveTag}.`
          : abortedNoSockets
            ? `Dihentikan: semua socket terputus (${this.voteKickRun.sent} kick terkirim).`
            : this.voteKickRunServerError
              ? `${this.voteKickRunServerError}${autoDelayTag}${adaptiveTag}`
              : allCompletedByKick
                ? `Selesai lebih cepat: semua target sudah ditandai KICKED (${this.voteKickRun.sent} kick terkirim)${syncTag}${autoDelayTag}${adaptiveTag}.`
                : `Selesai ${loops} putaran (${this.voteKickRun.sent} kick terkirim)${syncTag}${autoDelayTag}${adaptiveTag}.`;
      }
      if (latestTargets.some((t) => !selfSet.has(t.toLowerCase()) && !this.isTargetKicked(t))) {
        this.scheduleDuelPostRunVerify(roomId, myVerifyEpoch);
      }
      return { sent: this.voteKickRun.sent };
    } finally {
      if (this.voteKickRunId === myRunId) {
        this.voteKickRun.running = false;
        this.emitNow();
      }
    }
  }

  public stopVoteKick(): void {
    this.cancelVoteKick = true;
    for (const acc of this.accounts.values()) {
      this.clearPendingKickRetry(acc);
    }
    this.voteKickRun.running = false;
    this.voteKickRun.lastResult = 'Dihentikan oleh pengguna.';
    this.emitNow();
  }

  private parseFloodDelay(val: number | undefined, fallback: number): number {
    if (typeof val !== 'number' || !Number.isFinite(val)) return fallback;
    return Math.max(0, Math.min(600_000, Math.floor(val)));
  }

  private getSortedReadyAccountsForFlood(): InternalAccount[] {
    return Array.from(this.accounts.values())
      .filter((a) => a.phase === 'ready' && Boolean(a.udpSocket))
      .sort((a, b) => (a.slotIndex ?? 999) - (b.slotIndex ?? 999) || a.username.localeCompare(b.username));
  }

  private async enterRoomForFlood(
    acc: InternalAccount,
    roomId: string,
    runId: number,
    reenterIfJoined = true
  ): Promise<boolean> {
    if (this.cancelFlood || this.destroyed || this.floodRunId !== runId) return false;
    if (acc.phase !== 'ready' || !acc.udpSocket || !acc.udpSessionId || !acc.sessionKey) {
      throw new Error(`Socket ${acc.username} belum siap.`);
    }

    const roomLower = roomId.toLowerCase();
    const alreadyInRoom = Array.from(acc.joinedRooms).some((r) =>
      this.roomsLooselyMatch(r, roomId)
    );
    if (alreadyInRoom) {
      if (!reenterIfJoined) {
        return true;
      }
      try {
        this.leaveRoom(roomId, acc.id, true);
      } catch {
        // ignore
      }
      await this.sleepInterruptibleFlood(25, runId);
      if (this.cancelFlood || this.destroyed || this.floodRunId !== runId) return false;
    }

    if (acc.pendingJoin) {
      clearTimeout(acc.pendingJoin.timeoutTimer);
      acc.pendingJoin.resolve(false);
      acc.pendingJoin = null;
    }

    return await new Promise<boolean>((resolve) => {
      let settled = false;
      let timeoutTimer: ReturnType<typeof setTimeout> | null = null;

      const finish = (ok: boolean) => {
        if (settled) return;
        settled = true;
        if (timeoutTimer) {
          clearTimeout(timeoutTimer);
          timeoutTimer = null;
        }
        this.floodAbortCallbacks.delete(abortHook);
        if (acc.pendingJoin?.resolve === finish) {
          acc.pendingJoin = null;
        }
        resolve(ok);
      };

      const abortHook = () => {
        finish(false);
      };
      this.floodAbortCallbacks.add(abortHook);

      timeoutTimer = setTimeout(() => {
        finish(false);
      }, Math.min(this.config.joinTimeoutMs, 1200));

      acc.pendingJoin = {
        roomId,
        resolve: finish,
        timeoutTimer,
      };

      acc.leftCooldownUntilByRoom.delete(roomLower);
      acc.desiredRooms.add(roomId);
      const bodyBytes = encodeRoomRefBody(roomId);
      try {
        this.sendAuthenticatedFrame({
          acc,
          opcode: MIGPY_OPCODES.OP_JOIN,
          bodyFieldNumber: 21,
          bodyBytes,
          reliable: true,
          roomId,
          frameType: 'OP_JOIN',
          logPayload: { roomId },
        });
      } catch {
        finish(false);
      }
    });
  }

  public startFlood(params: {
    roomId: string;
    mode: FloodMode;
    messages: string[];
    delayMs?: number;
    delayFloodMs?: number;
    delayFastrollMs?: number;
    delayRollfloodMs?: number;
  }): FloodRunState {
    if (this.floodRun.running) {
      const activeLabel = this.floodRun.mode ? this.floodRun.mode.toUpperCase() : 'FLOOD';
      throw new Error(`${activeLabel} masih aktif. Tekan STOP terlebih dahulu.`);
    }

    const roomId = params.roomId.trim();
    if (!roomId) throw new Error('Nama Room wajib diisi.');

    const mode: FloodMode =
      params.mode === 'rollflood' || params.mode === 'fastroll' ? params.mode : 'flood';

    const cleanMessages = params.messages.map((m) => m.trim()).filter((m) => m.length > 0);
    if (mode !== 'fastroll' && cleanMessages.length === 0) {
      throw new Error('Isi minimal 1 textbox pesan terlebih dahulu.');
    }

    const readyAccounts = this.getSortedReadyAccountsForFlood();
    if (readyAccounts.length === 0) {
      throw new Error('Socket Ready: 0. Login akun di SETTING terlebih dahulu.');
    }

    const delayFloodMs = this.parseFloodDelay(
      params.delayFloodMs ?? (mode === 'flood' ? params.delayMs : undefined),
      2
    );
    const delayFastrollMs = this.parseFloodDelay(
      params.delayFastrollMs ?? (mode === 'fastroll' ? params.delayMs : undefined),
      50
    );
    const delayRollfloodMs = this.parseFloodDelay(
      params.delayRollfloodMs ?? (mode === 'rollflood' ? params.delayMs : undefined),
      75
    );

    const myRunId = ++this.floodRunId;
    this.cancelFlood = false;
    this.floodRun = {
      running: true,
      mode,
      roomId,
      delayFloodMs,
      delayFastrollMs,
      delayRollfloodMs,
      sentCount: 0,
      failedCount: 0,
      currentLoop: 1,
      currentLineIndex: 0,
      statusText: `Menjalankan ${mode.toUpperCase()} di ${roomId} (${readyAccounts.length} socket)...`,
      startedAt: nowIso(),
    };
    this.emitNow();

    void this.executeFloodLoop({
      runId: myRunId,
      roomId,
      mode,
      messages: cleanMessages,
      delayFloodMs,
      delayFastrollMs,
      delayRollfloodMs,
    });

    return { ...this.floodRun };
  }

  private async sleepInterruptibleFlood(
    ms: number,
    runId: number,
    anchorStartNs?: bigint
  ): Promise<void> {
    if (ms <= 0) return;
    await waitPreciseMs(
      ms,
      () => this.cancelFlood || this.destroyed || this.floodRunId !== runId,
      anchorStartNs
    );
  }

  private async executeFloodLoop(params: {
    runId: number;
    roomId: string;
    mode: FloodMode;
    messages: string[];
    delayFloodMs: number;
    delayFastrollMs: number;
    delayRollfloodMs: number;
  }): Promise<void> {
    const {
      runId,
      roomId,
      mode,
      messages,
      delayFloodMs,
      delayFastrollMs,
      delayRollfloodMs,
    } = params;
    let sockIdx = 0;
    let loopCount = 1;

    try {
      if (mode === 'flood') {
        const initialReady = this.getSortedReadyAccountsForFlood();
        if (initialReady.length === 0) {
          this.floodRun.statusText = 'FLOOD berhenti: tidak ada socket UDP yang siap.';
          return;
        }
        this.floodRun.statusText = `FLOOD • Memasukkan semua ${initialReady.length} socket ke ${roomId}...`;
        this.emitNow();

        await Promise.all(
          initialReady.map(async (acc) => {
            if (this.cancelFlood || this.destroyed || this.floodRunId !== runId) return false;
            return await this.enterRoomForFlood(acc, roomId, runId, false).catch(() => false);
          })
        );

        if (this.cancelFlood || this.destroyed || this.floodRunId !== runId) {
          return;
        }
      }

      while (!this.cancelFlood && !this.destroyed && this.floodRunId === runId) {
        const readyAccounts = this.getSortedReadyAccountsForFlood();
        if (readyAccounts.length === 0) {
          this.floodRun.statusText = `${mode.toUpperCase()} berhenti: tidak ada socket UDP yang siap.`;
          break;
        }

        if (sockIdx >= readyAccounts.length) {
          sockIdx = 0;
        }

        const acc = readyAccounts[sockIdx];
        this.floodRun.currentLoop = loopCount;

        if (mode === 'flood') {
          // FLOOD: setiap socket bergantian memilih pesan acak dari textbox dengan jeda delayFloodMs antar socket
          const floodStepStartNs = process.hrtime.bigint();
          const randomIndex = Math.floor(Math.random() * messages.length);
          const line = messages[randomIndex];
          this.floodRun.currentLineIndex = randomIndex;
          try {
            const res = this.sendRoomMessage({
              accountId: acc.id,
              roomId,
              content: line,
              suppressEmit: true,
            });
            this.floodRun.sentCount += res.sentCount;
          } catch {
            this.floodRun.failedCount += 1;
          }

          sockIdx += 1;
          if (sockIdx >= readyAccounts.length) {
            sockIdx = 0;
            loopCount += 1;
          }

          this.floodRun.statusText = `FLOOD aktif • Loop #${loopCount} • ${acc.username} kirim acak • ${this.floodRun.sentCount} terkirim`;
          this.scheduleEmit();
          if (delayFloodMs > 0) {
            const nextFloodAcc = readyAccounts[sockIdx];
            const floodGap = this.computeLatencyAlignedWaitMs(delayFloodMs, roomId, {
              mode: 'gap',
              fromAcc: acc,
              toAcc: nextFloodAcc,
            });
            if (floodGap.effectiveMs > 0) {
              await this.sleepInterruptibleFlood(floodGap.effectiveMs, runId, floodStepStartNs);
            } else {
              await new Promise<void>((resolve) => setImmediate(resolve));
            }
          } else {
            await new Promise<void>((resolve) => setImmediate(resolve));
          }
        } else if (mode === 'fastroll') {
          // FASTROLL: soket 1 enter room -> leave room -> delay fastroll -> baru berpindah ke soket 2 -> kembali ke awal
          const socketOrderNum = sockIdx + 1;
          this.floodRun.statusText = `FASTROLL aktif • Loop #${loopCount} • Soket ${socketOrderNum} (${acc.username}) enter room...`;
          this.scheduleEmit();
          try {
            await this.enterRoomForFlood(acc, roomId, runId);
            this.leaveRoom(roomId, acc.id, true);
            if (!this.cancelFlood && !this.destroyed && this.floodRunId === runId) {
              this.floodRun.sentCount += 1;
            }
          } catch {
            this.floodRun.failedCount += 1;
          }

          if (this.cancelFlood || this.destroyed || this.floodRunId !== runId) {
            break;
          }

          this.floodRun.statusText = `FASTROLL aktif • Loop #${loopCount} • Soket ${socketOrderNum} (${acc.username}) enter & leave • Delay ${delayFastrollMs}ms`;
          this.scheduleEmit();

          if (delayFastrollMs > 0) {
            const nextFastrollAcc = readyAccounts[(sockIdx + 1) % readyAccounts.length];
            const fastrollGap = this.computeLatencyAlignedWaitMs(delayFastrollMs, roomId, {
              mode: 'gap',
              fromAcc: acc,
              toAcc: nextFastrollAcc,
            });
            if (fastrollGap.effectiveMs > 0) {
              await this.sleepInterruptibleFlood(fastrollGap.effectiveMs, runId);
            } else {
              await new Promise<void>((resolve) => setImmediate(resolve));
            }
          } else {
            await new Promise<void>((resolve) => setImmediate(resolve));
          }

          sockIdx += 1;
          if (sockIdx >= readyAccounts.length) {
            sockIdx = 0;
            loopCount += 1;
          }
        } else {
          // ROLLFLOOD: soket 1 enter room -> jeda rollflood -> sendtext acak -> leave room -> baru berpindah ke socket selanjutnya
          const socketOrderNum = sockIdx + 1;
          let entered = false;
          this.floodRun.statusText = `ROLLFLOOD aktif • Loop #${loopCount} • Soket ${socketOrderNum} (${acc.username}) enter room...`;
          this.scheduleEmit();
          try {
            const joinOk = await this.enterRoomForFlood(acc, roomId, runId, true);
            entered = joinOk || !this.cancelFlood;
          } catch {
            this.floodRun.failedCount += 1;
          }

          if (this.cancelFlood || this.destroyed || this.floodRunId !== runId) {
            if (entered) {
              try {
                this.leaveRoom(roomId, acc.id, true);
              } catch {
                // ignore
              }
            }
            break;
          }

          if (entered && delayRollfloodMs > 0) {
            const rollWait = this.computeLatencyAlignedWaitMs(delayRollfloodMs, roomId, {
              mode: 'countdown',
              toAcc: acc,
            });
            this.floodRun.statusText =
              rollWait.leadMs > 0 && rollWait.effectiveMs !== delayRollfloodMs
                ? `ROLLFLOOD aktif • Loop #${loopCount} • Soket ${socketOrderNum} (${acc.username}) jeda ${Math.round(rollWait.effectiveMs)}ms (lead ${rollWait.leadMs}ms)...`
                : `ROLLFLOOD aktif • Loop #${loopCount} • Soket ${socketOrderNum} (${acc.username}) jeda ${delayRollfloodMs}ms...`;
            this.scheduleEmit();
            if (rollWait.effectiveMs > 0) {
              await this.sleepInterruptibleFlood(rollWait.effectiveMs, runId);
            }
          }

          if (this.cancelFlood || this.destroyed || this.floodRunId !== runId) {
            if (entered) {
              try {
                this.leaveRoom(roomId, acc.id, true);
              } catch {
                // ignore
              }
            }
            break;
          }

          if (entered) {
            const randomIndex = Math.floor(Math.random() * messages.length);
            const line = messages[randomIndex];
            this.floodRun.currentLineIndex = randomIndex;
            try {
              const res = this.sendRoomMessage({
                accountId: acc.id,
                roomId,
                content: line,
                suppressEmit: true,
              });
              this.floodRun.sentCount += res.sentCount;
            } catch {
              this.floodRun.failedCount += 1;
            }

            try {
              this.leaveRoom(roomId, acc.id, true);
            } catch {
              // ignore
            }
          }

          if (this.cancelFlood || this.destroyed || this.floodRunId !== runId) {
            break;
          }

          this.floodRun.statusText = `ROLLFLOOD aktif • Loop #${loopCount} • Soket ${socketOrderNum} (${acc.username}) send acak & leave • ${this.floodRun.sentCount} terkirim`;
          this.scheduleEmit();

          sockIdx += 1;
          if (sockIdx >= readyAccounts.length) {
            sockIdx = 0;
            loopCount += 1;
          }
        }
      }
    } finally {
      if (this.floodRunId === runId) {
        this.floodRun.running = false;
        if (this.cancelFlood) {
          this.floodRun.statusText = `${mode.toUpperCase()} dihentikan (${this.floodRun.sentCount} terkirim).`;
        }
        this.emitNow();
      }
    }
  }

  private abortPendingFloodRuns(): void {
    this.floodRunId += 1;
    this.cancelFlood = true;
    this.floodRun.running = false;
    for (const cb of Array.from(this.floodAbortCallbacks)) {
      try {
        cb();
      } catch {
        // ignore
      }
    }
    this.floodAbortCallbacks.clear();
  }

  private leaveFloodRoomAllSockets(roomId: string): void {
    const cleanRoom = roomId.trim();
    if (!cleanRoom) return;
    const relevant = Array.from(this.accounts.values())
      .filter(
        (acc) =>
          acc.phase === 'ready' ||
          Array.from(acc.joinedRooms).some((r) => this.roomsLooselyMatch(r, cleanRoom)) ||
          Array.from(acc.desiredRooms).some((r) => this.roomsLooselyMatch(r, cleanRoom)) ||
          acc.joinQueue.some((r) => this.roomsLooselyMatch(r, cleanRoom)) ||
          this.roomsLooselyMatch(acc.pendingJoin?.roomId || '', cleanRoom)
      )
      .sort((a, b) => (a.slotIndex ?? 999) - (b.slotIndex ?? 999) || a.username.localeCompare(b.username));

    const staggerMs = relevant.length > 1 ? 75 : 0;
    relevant.forEach((acc, idx) => {
      if (acc.leaveDelayTimer) {
        clearTimeout(acc.leaveDelayTimer);
        acc.leaveDelayTimer = null;
      }
      acc.joinGeneration += 1;
      const myGen = acc.joinGeneration;
      const delayMs = idx * staggerMs;
      if (delayMs > 0 && acc.phase === 'ready' && acc.udpSocket && acc.udpSessionId && acc.sessionKey) {
        acc.pendingJoin && clearTimeout(acc.pendingJoin.timeoutTimer);
        if (acc.pendingJoin) {
          acc.pendingJoin.resolve(false);
          acc.pendingJoin = null;
        }
        for (const r of Array.from(acc.joinedRooms)) {
          if (this.roomsLooselyMatch(r, cleanRoom)) acc.joinedRooms.delete(r);
        }
        for (const r of Array.from(acc.desiredRooms)) {
          if (this.roomsLooselyMatch(r, cleanRoom)) acc.desiredRooms.delete(r);
        }
        acc.joinQueue = acc.joinQueue.filter((r) => !this.roomsLooselyMatch(r, cleanRoom));
        if (acc.activeRoom && this.roomsLooselyMatch(acc.activeRoom, cleanRoom)) {
          acc.activeRoom = Array.from(acc.joinedRooms)[0] ?? null;
          this.invalidateRoutingToken(acc);
        }
        acc.leaveDelayTimer = setTimeout(() => {
          acc.leaveDelayTimer = null;
          if (this.destroyed || acc.joinGeneration !== myGen) return;
          try {
            this.leaveRoom(cleanRoom, acc.id, true);
          } catch {
            // ignore individual socket leave error
          }
        }, delayMs);
      } else {
        try {
          this.leaveRoom(cleanRoom, acc.id, true);
        } catch {
          // ignore individual socket leave error
        }
      }
    });
  }

  public stopFlood(): FloodRunState {
    const wasRunning = this.floodRun.running;
    const label = this.floodRun.mode ? this.floodRun.mode.toUpperCase() : 'FLOOD';
    const targetRoomId = this.floodRun.roomId.trim() || this.voteKickConfig.roomId.trim();
    this.abortPendingFloodRuns();
    if (targetRoomId) {
      this.leaveFloodRoomAllSockets(targetRoomId);
    }
    if (wasRunning) {
      this.floodRun.statusText = targetRoomId
        ? `${label} dihentikan • semua socket leave ${targetRoomId} (${this.floodRun.sentCount} terkirim).`
        : `${label} dihentikan (${this.floodRun.sentCount} terkirim).`;
    } else if (this.floodRun.sentCount > 0 || targetRoomId) {
      this.floodRun.statusText = targetRoomId
        ? `Flood berhenti • semua socket leave ${targetRoomId}.`
        : `Flood berhenti (${this.floodRun.sentCount} terkirim).`;
    }
    this.emitNow();
    return { ...this.floodRun };
  }

  public getGuardSnapshot(): GuardState {
    const acc = this.guardAccount;
    const rawActiveRoom = acc?.activeRoom ?? null;
    const friendlyActiveRoom =
      rawActiveRoom &&
      /^\d+$/.test(rawActiveRoom) &&
      this.guardRoomId &&
      !/^\d+$/.test(this.guardRoomId)
        ? this.guardRoomId
        : rawActiveRoom;
    return {
      loggedIn: Boolean(acc && acc.token),
      username: acc?.username ?? '',
      phase: acc?.phase ?? 'disconnected',
      activeRoom: friendlyActiveRoom,
      joinedRooms: acc ? Array.from(acc.joinedRooms) : [],
      latencyMs: acc?.latencyMs ?? null,
      lastError: acc?.lastError ?? null,
      roomId: this.guardRoomId,
      kickDelayMs: this.guardKickDelayMs,
      roomUsers: [...this.guardRoomUsers],
      targets: [...this.guardTargets],
      filters: [...this.guardFilters],
      autoListingUsers: this.guardAutoScanInFlight,
      autoKickOnEnter: this.guardAutoKickOnEnter,
      banRun: { ...this.guardBanRun },
    };
  }

  private createGuardInternalAccount(username: string, password: string): InternalAccount {
    return {
      id: 'guard',
      slotIndex: null,
      username,
      password,
      invisible: false,
      phase: 'disconnected',
      token: null,
      tokenType: 'Bearer',
      refreshToken: null,
      tokenExpiresAtMs: null,
      loginCookies: {},
      loginHeaders: {},
      refreshTimer: null,
      udpSocket: null,
      udpSessionId: null,
      userId: username,
      sessionKey: null,
      sessionKeyObject: null,
      clientNonce: crypto.randomBytes(16),
      sequence: 1,
      authRetryCount: 0,
      reconnectAttempt: 0,
      autoReconnect: true,
      manualDisconnect: false,
      authTimer: null,
      reconnectTimer: null,
      heartbeatTimer: null,
      watchdogTimer: null,
      lastIncomingAtMs: null,
      lastPingSentPerfMs: null,
      lastPingSentAt: null,
      lastPongAt: null,
      latencyMs: null,
      joinedRooms: new Set(),
      desiredRooms: new Set(),
      activeRoom: null,
      joinQueue: [],
      pendingJoin: null,
      joinDelayTimer: null,
      leaveDelayTimer: null,
      joinGeneration: 0,
      cooldownUntilByRoom: new Map(),
      leftCooldownUntilByRoom: new Map(),
      balance: 0,
      lastError: null,
      lastErrorCode: null,
      profile: null,
      messagesSent: 0,
      kicksSent: 0,
      connectedAt: null,
    };
  }

  public async loginGuard(usernameRaw: string, password: string): Promise<GuardState> {
    const username = usernameRaw.trim();
    if (!username || !password) {
      throw new Error('Username Guard dan Password Guard wajib diisi.');
    }

    if (this.guardAccount) {
      await this.logoutGuard(true);
    }

    const acc = this.createGuardInternalAccount(username, password);
    acc.phase = 'rest_logging_in';
    this.guardAccount = acc;
    this.emitNow();

    this.addLog({
      direction: 'rest',
      accountId: 'guard',
      username,
      channel: 'REST',
      frameType: 'POST /v1/login (Guard)',
      payload: {
        url: `${this.config.restBaseUrl}/v1/login`,
        username,
        password,
        invisible: false,
      },
    });

    try {
      const res = await this.restLoginCall(username, password, false);
      if (this.guardAccount !== acc) {
        return this.getGuardSnapshot();
      }
      acc.username = res.confirmedUser;
      acc.userId = res.confirmedUser;
      acc.token = res.token;
      acc.tokenType = res.tokenType;
      acc.refreshToken = res.refreshToken;
      acc.tokenExpiresAtMs = Date.now() + res.expiresIn * 1000;
      acc.loginCookies = res.cookies;
      acc.loginHeaders = res.headers;
      acc.balance = res.balance;
      acc.lastError = null;
      acc.lastErrorCode = null;

      this.addLog({
        direction: 'recv',
        accountId: 'guard',
        username: acc.username,
        channel: 'REST',
        frameType: 'Guard login success',
        payload: {
          username: acc.username,
          balance: acc.balance,
          expiresIn: res.expiresIn,
          token: '[REDACTED]',
        },
      });

      this.scheduleTokenRefresh(acc, res.expiresIn);
      this.startUdpHandshake(acc, 0);
      this.emitNow();
      return this.getGuardSnapshot();
    } catch (err) {
      const typedErr = err as Error & { code?: string };
      acc.phase = 'error';
      acc.lastError = typedErr.message;
      acc.lastErrorCode = typedErr.code || 'REST_LOGIN_FAILED';
      acc.token = null;
      acc.refreshToken = null;
      acc.loginCookies = {};
      acc.loginHeaders = {};
      this.emitNow();
      throw err;
    }
  }

  private stopGuardRoomWatcher(): void {
    this.guardWatcherEpoch += 1;
    this.guardWatcherRunning = false;
    this.guardLastFetchRateLimited = false;
    this.guardLastRosterLower.clear();
    this.guardRosterSeeded = false;
    this.guardRecentEnterKickAtByUser.clear();
    this.guardRecentAutoScanAtByActor.clear();
    this.guardForceKickEnteredUsers.clear();
    this.guardDismissedAutoTargets.clear();
  }

  private startGuardRoomWatcher(roomId: string): void {
    const targetRoom = roomId.trim();
    if (this.destroyed || !targetRoom) return;

    this.guardWatcherEpoch += 1;
    const myEpoch = this.guardWatcherEpoch;
    this.guardWatcherRunning = true;
    this.guardLastFetchRateLimited = false;

    void (async () => {
      try {
        while (!this.destroyed && this.guardWatcherRunning && this.guardWatcherEpoch === myEpoch) {
          const acc = this.guardAccount;
          if (!acc || !acc.token) break;

          if (acc.phase !== 'ready') {
            await sleep(200);
            continue;
          }

          const inRoom =
            Boolean(acc.activeRoom) || acc.joinedRooms.size > 0 || acc.desiredRooms.size > 0;
          if (!inRoom) break;

          const watchRoom = (
            acc.activeRoom ||
            Array.from(acc.joinedRooms)[0] ||
            Array.from(acc.desiredRooms)[0] ||
            this.guardRoomId ||
            targetRoom
          ).trim();
          if (!watchRoom) break;

          let hadError = false;
          if (!this.guardAutoScanInFlight) {
            try {
              await this.fetchGuardRoomUsers(watchRoom, {
                silentError: true,
                detectNewcomers: true,
                skipNoChangeEmit: true,
              });
            } catch {
              hadError = true;
            }
          }

          if (this.destroyed || !this.guardWatcherRunning || this.guardWatcherEpoch !== myEpoch) {
            break;
          }

          const pauseMs = this.guardLastFetchRateLimited || hadError ? 2000 : 900;
          await sleep(pauseMs);
        }
      } finally {
        if (this.guardWatcherEpoch === myEpoch) {
          this.guardWatcherRunning = false;
        }
      }
    })();
  }

  public async logoutGuard(suppressEmit = false): Promise<GuardState> {
    this.guardSessionSeq += 1;
    this.guardListEpoch += 1;
    this.stopGuardRoomWatcher();
    if (this.guardVerifyTimer) {
      clearTimeout(this.guardVerifyTimer);
      this.guardVerifyTimer = null;
    }
    this.guardPendingAutoRescan = false;
    this.guardPendingKick = false;
    this.guardPendingForceKick = false;
    this.guardForceKickEnteredUsers.clear();
    this.guardBanCancel = true;
    this.guardBanRunId += 1;
    this.guardBanRun = {
      running: false,
      action: null,
      roomId: '',
      totalCount: 0,
      sentCount: 0,
      failedCount: 0,
      currentTarget: null,
      statusText: 'Siap.',
    };

    const acc = this.guardAccount;
    this.guardAccount = null;
    this.guardRoomUsers = [];
    this.guardTargets = [];
    this.guardKnownIdenticalTemplates.clear();
    this.guardDismissedAutoTargets.clear();
    this.guardKickAttemptedAtByUser.clear();
    this.guardRecentEnterKickAtByUser.clear();
    this.guardRecentAutoScanAtByActor.clear();

    if (acc) {
      acc.manualDisconnect = true;
      acc.autoReconnect = false;
      acc.joinGeneration += 1;

      const roomsMap = new Map<string, string>();
      const addLeaveRoom = (rm?: string | null) => {
        const clean = rm?.trim();
        if (clean && !roomsMap.has(clean.toLowerCase())) {
          roomsMap.set(clean.toLowerCase(), clean);
        }
      };
      for (const rm of acc.joinedRooms) addLeaveRoom(rm);
      for (const rm of acc.desiredRooms) addLeaveRoom(rm);
      addLeaveRoom(acc.activeRoom);
      addLeaveRoom(acc.pendingJoin?.roomId);
      if (acc.phase === 'ready' && this.guardRoomId.trim()) {
        addLeaveRoom(this.guardRoomId);
      }

      if (acc.joinDelayTimer) {
        clearTimeout(acc.joinDelayTimer);
        acc.joinDelayTimer = null;
      }
      if (acc.leaveDelayTimer) {
        clearTimeout(acc.leaveDelayTimer);
        acc.leaveDelayTimer = null;
      }
      if (acc.pendingJoin) {
        clearTimeout(acc.pendingJoin.timeoutTimer);
        acc.pendingJoin.resolve(false);
        acc.pendingJoin = null;
      }
      acc.joinQueue = [];

      const cooldownUntil = Date.now() + 8000;
      for (const rmLower of roomsMap.keys()) {
        acc.leftCooldownUntilByRoom.set(rmLower, cooldownUntil);
      }

      let sentLeave = false;
      if (acc.phase === 'ready' && acc.udpSocket && acc.udpSessionId && acc.sessionKey) {
        for (const rm of roomsMap.values()) {
          try {
            const leaveBody = encodeRoomRefBody(rm);
            this.sendAuthenticatedFrame({
              acc,
              opcode: MIGPY_OPCODES.OP_LEAVE,
              bodyFieldNumber: 21,
              bodyBytes: leaveBody,
              reliable: true,
              roomId: rm,
              frameType: 'OP_LEAVE',
              logPayload: { roomId: rm, role: 'guard_logout' },
            });
            sentLeave = true;
          } catch {
            // ignore
          }
        }
      }

      acc.joinedRooms.clear();
      acc.desiredRooms.clear();
      acc.activeRoom = null;

      if (!suppressEmit) {
        this.emitNow();
      }

      if (sentLeave && !this.destroyed) {
        await sleep(100);
        if (!suppressEmit && !this.destroyed && acc.token && roomsMap.size > 0) {
          const selfLower = acc.username.trim().toLowerCase();
          let retried = false;
          for (const rm of roomsMap.values()) {
            const presentUsers = await this.fetchRoomUsernamesSilent(rm, acc);
            if (presentUsers && presentUsers.has(selfLower)) {
              if (acc.phase === 'ready' && acc.udpSocket && acc.udpSessionId && acc.sessionKey) {
                try {
                  const leaveBody = encodeRoomRefBody(rm);
                  this.sendAuthenticatedFrame({
                    acc,
                    opcode: MIGPY_OPCODES.OP_LEAVE,
                    bodyFieldNumber: 21,
                    bodyBytes: leaveBody,
                    reliable: true,
                    roomId: rm,
                    frameType: 'OP_LEAVE',
                    logPayload: { roomId: rm, role: 'guard_logout_retry' },
                  });
                  retried = true;
                } catch {
                  // ignore
                }
              }
            }
          }
          if (retried && !this.destroyed) {
            await sleep(90);
          }
        }
      }

      if (acc.refreshTimer) {
        clearTimeout(acc.refreshTimer);
        acc.refreshTimer = null;
      }
      this.closeUdpSocketOnly(acc);
      acc.token = null;
      acc.refreshToken = null;
      acc.tokenExpiresAtMs = null;
      acc.loginCookies = {};
      acc.loginHeaders = {};
      acc.phase = 'disconnected';
    }

    if (!suppressEmit) {
      this.emitNow();
    }
    return this.getGuardSnapshot();
  }

  public async enterGuardRoom(roomIdRaw: string): Promise<GuardState> {
    const roomId = roomIdRaw.trim();
    if (!roomId) throw new Error('Nama Room wajib diisi.');
    this.guardRoomId = roomId;

    const acc = this.guardAccount;
    if (!acc || !acc.token) {
      throw new Error('Login Guard terlebih dahulu.');
    }
    if (acc.phase !== 'ready') {
      throw new Error(`Socket Guard belum ready (status: ${acc.phase}).`);
    }

    if (this.guardVerifyTimer) {
      clearTimeout(this.guardVerifyTimer);
      this.guardVerifyTimer = null;
    }
    this.guardPendingAutoRescan = false;
    this.guardPendingKick = false;

    const roomLower = roomId.toLowerCase();
    this.guardSessionSeq += 1;
    this.guardListEpoch += 1;
    acc.joinGeneration += 1;
    const gen = acc.joinGeneration;
    acc.leftCooldownUntilByRoom.delete(roomLower);
    acc.desiredRooms.add(roomId);
    acc.lastError = null;
    this.guardRoomUsers = [];
    this.guardTargets = [];
    this.guardKnownIdenticalTemplates.clear();
    this.guardDismissedAutoTargets.clear();
    this.guardKickAttemptedAtByUser.clear();
    this.guardLastRosterLower.clear();
    this.guardRosterSeeded = false;
    this.guardRecentEnterKickAtByUser.clear();
    this.guardRecentAutoScanAtByActor.clear();
    this.guardForceKickEnteredUsers.clear();
    this.emitNow();

    // Start fast backend LIST USER immediately without waiting for join timeout
    this.startGuardRoomWatcher(roomId);

    const ok = await this.sendJoinAttemptWait(acc, roomId, gen, 4000);
    if (!ok && acc.joinGeneration === gen && acc.phase === 'ready') {
      this.enqueueJoinRoom(acc, roomId, 0);
    }

    // Ensure initial room roster is populated before returning
    try {
      await this.fetchGuardRoomUsers(roomId);
    } catch {
      // ignore if room list REST returns non-200 immediately
    }

    this.emitNow();
    return this.getGuardSnapshot();
  }

  public leaveGuardRoom(roomIdRaw?: string): GuardState {
    this.guardSessionSeq += 1;
    this.guardListEpoch += 1;
    this.stopGuardRoomWatcher();
    if (this.guardVerifyTimer) {
      clearTimeout(this.guardVerifyTimer);
      this.guardVerifyTimer = null;
    }
    this.guardPendingAutoRescan = false;
    this.guardPendingKick = false;
    this.guardBanCancel = true;
    this.guardBanRunId += 1;
    if (this.guardBanRun.running) {
      this.guardBanRun = {
        ...this.guardBanRun,
        running: false,
        currentTarget: null,
        statusText: `Dihentikan saat Guard leave (${this.guardBanRun.sentCount}/${this.guardBanRun.totalCount} terkirim).`,
      };
    }
    const acc = this.guardAccount;
    if (typeof roomIdRaw === 'string' && roomIdRaw.trim()) {
      this.guardRoomId = roomIdRaw.trim();
    }
    if (!acc || !acc.token) {
      throw new Error('Login Guard terlebih dahulu.');
    }

    const roomsToLeave = new Set<string>([
      ...acc.joinedRooms,
      ...acc.desiredRooms,
      ...(acc.activeRoom ? [acc.activeRoom] : []),
      ...(acc.pendingJoin?.roomId ? [acc.pendingJoin.roomId] : []),
    ]);
    if (roomIdRaw?.trim()) {
      roomsToLeave.add(roomIdRaw.trim());
    } else if (this.guardRoomId.trim()) {
      roomsToLeave.add(this.guardRoomId.trim());
    }

    acc.joinGeneration += 1;
    if (acc.pendingJoin) {
      clearTimeout(acc.pendingJoin.timeoutTimer);
      acc.pendingJoin.resolve(false);
      acc.pendingJoin = null;
    }
    acc.joinQueue = [];
    const cooldownUntil = Date.now() + 8000;
    for (const r of roomsToLeave) {
      acc.leftCooldownUntilByRoom.set(r.toLowerCase(), cooldownUntil);
    }

    if (acc.phase === 'ready' && acc.udpSocket && acc.udpSessionId && acc.sessionKey) {
      for (const r of roomsToLeave) {
        try {
          const leaveBody = encodeRoomRefBody(r);
          this.sendAuthenticatedFrame({
            acc,
            opcode: MIGPY_OPCODES.OP_LEAVE,
            bodyFieldNumber: 21,
            bodyBytes: leaveBody,
            reliable: true,
            roomId: r,
            frameType: 'OP_LEAVE',
            logPayload: { roomId: r, role: 'guard_leave' },
          });
        } catch {
          // ignore
        }
      }
    }

    acc.joinedRooms.clear();
    acc.desiredRooms.clear();
    acc.activeRoom = null;
    this.guardRoomUsers = [];
    this.guardTargets = [];
    this.guardKnownIdenticalTemplates.clear();
    this.guardDismissedAutoTargets.clear();
    this.guardKickAttemptedAtByUser.clear();
    this.guardRecentEnterKickAtByUser.clear();
    this.guardRecentAutoScanAtByActor.clear();
    this.guardForceKickEnteredUsers.clear();
    this.emitNow();
    return this.getGuardSnapshot();
  }

  private normalizeGuardIdenticalTemplate(username: string): string | null {
    const clean = username.trim().toLowerCase();
    if (!clean || !/\d/.test(clean)) return null;
    return clean.replace(/\d+/g, '{N}');
  }

  private cleanNoticeText(text: string): string {
    return text.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, ' ').replace(/\0/g, '').replace(/\s+/g, ' ').trim();
  }

  private normalizeKickNoticeText(text: string): string {
    return this.cleanNoticeText(text).replace(
      /\s*[\[(][^\])\n]{1,16}[\])]\s*(?=(?:has\s+(?:already\s+)?been\s+kicked|was(?:\s+already)?\s+kicked|is\s+kicked|kicked|has\s+(?:already\s+)?been\s+booted|was(?:\s+already)?\s+booted|booted|voted\s+off|telah\s+di[- ]?kick|berhasil\s+di[- ]?kick|sudah\s+di[- ]?kick|telah\s+dikeluarkan|berhasil\s+dikeluarkan|sudah\s+dikeluarkan|terkick)\b)/gi,
      ' '
    );
  }

  private isRoomKickedNotice(text: string): boolean {
    const clean = this.normalizeKickNoticeText(text);
    if (!clean) return false;
    if (clean.includes('?')) return false;
    const hasStrictConfirmedKickPhrase =
      /\b(has\s+(?:already\s+)?been\s+kicked|was(?:\s+already)?\s+kicked|is\s+kicked|kicked\s+from|kicked\s+out|has\s+(?:already\s+)?been\s+booted|was(?:\s+already)?\s+booted|booted\s+from|booted\s+out|voted\s+off|telah\s+di[- ]?kick|berhasil\s+di[- ]?kick|sudah\s+di[- ]?kick|telah\s+dikeluarkan|berhasil\s+dikeluarkan|sudah\s+dikeluarkan|terkick)\b/i.test(
        clean
      );
    if (
      /\b(kicked\s+off|vote\s+to\s+kick|voted?\s+to\s+kick|voting\s+to\s+kick|being\s+voted\s+off|is\s+being\s+voted|is\s+up\s+for|is\s+facing)\b/i.test(
        clean
      )
    ) {
      return false;
    }
    if (
      !hasStrictConfirmedKickPhrase &&
      /\b(vote[\s_-]*kick|kick[\s_-]*vote|votekick|kickvote)\b/i.test(clean)
    ) {
      return false;
    }
    if (
      /KICK_TARGET_NOT_IN_ROOM|TARGET_NOT_IN_ROOM|USER_NOT_IN_ROOM|NOT_IN_ROOM|NOT_IN_CHANNEL/i.test(clean) ||
      /\b(fail|failed|gagal|cannot|unable|denied|permission|forbidden|unauthorized|not\s+allowed|not\s+in\s+room|immune|cooldown|reject|rejected|not\s+kicked|not\s+been\s+kicked|wasn'?t\s+kicked|hasn'?t\s+been\s+kicked|isn'?t\s+kicked|never\s+kicked|almost\s+kicked|nearly\s+kicked|will\s+be\s+kicked|would\s+be\s+kicked|might\s+be\s+kicked|could\s+be\s+kicked|about\s+to\s+be\s+kicked|soon\s+kicked|nobody\s+kicked|no\s+one\s+kicked|0\s+kicked|not\s+yet\s+kicked|belum\s+terkick|belum\s+di[- ]?kick|tidak\s+di[- ]?kick|gagal\s+di[- ]?kick|batal|cancelled|canceled|expired|pending|started|dimulai|in\s+progress|needed|more\s+votes|kurang)\b/i.test(
        clean
      )
    ) {
      return false;
    }
    if (!hasStrictConfirmedKickPhrase && this.parseVoteKickAnnouncement(clean)) {
      return false;
    }
    if (
      /\b(?:if|when|unless|don'?t|do\s+not|did\s+not|didn'?t|never|kalau|jika|bila|jangan)\s+(?:the\s+)?[@"'`(<\[*]*[a-z0-9_.-]{2,32}["'`>)\]]*\s+(?:kicked|booted)\b/i.test(
        clean
      )
    ) {
      return false;
    }
    return (
      hasStrictConfirmedKickPhrase ||
      (/(?:^|\s|\]|\*)[@"'`(<\[*]*([a-z0-9_.-]{2,32})["'`>)\]]*\s+(?:kicked|booted)\s+(?:by|from|out)\b/i.test(
        clean
      ) &&
        !/(?:^|\s)(?:not|never|be|been|get|getting|got|will|would|could|should|may|might|can|to|if|when|vote|votes|voting|being|belum|tidak|tak|bukan|gagal|mau|akan|bisa|by|oleh)\s+(?:kicked|booted)\s+(?:by|from|out)\b/i.test(
          clean
        )) ||
      /(?:^|\s)(?!(?:not|never|be|been|get|getting|got|already|will|would|could|should|may|might|can|to|if|when|vote|votes|voting|being|just|someone|anyone|everyone|nobody|user|target|member|player|account|akun|room|channel|who|almost|nearly|soon|belum|tidak|tak|bukan|gagal|mau|akan|bisa|by|oleh)\b)[@"'`(<\[*]*[a-z0-9_.-]{2,32}["'`>)\]]*\s+kicked(?:\s*$|[.!])/i.test(
        clean
      ) ||
      /(?:^|\s)(?!(?:not|never|has|have|had|was|were|is|are|be|been|get|getting|got|will|would|could|should|may|might|can|to|if|when|want|wants|wanted|try|tries|tried|vote|votes|voted|voting|being|belum|tidak|tak|bukan|gagal|mau|akan|bisa|jangan|hasn'?t|haven'?t|didn'?t|don'?t|won'?t|can'?t|couldn'?t|wouldn'?t|shouldn'?t|wasn'?t|isn'?t)\b)[@"'`(<\[*]*[a-z0-9_.-]{2,32}["'`>)\]]*\s+kicked\s+(?!(?:from|by|out|off|in|up|back|the|a|an|room|channel|user|target|member|player|account|akun|someone|anyone|everyone|nobody|me|you|us|them|him|her|it|all|oleh|dari|ke)\b)[@"'`(<\[*]*[a-z0-9_.-]{2,32}["'`>)\]]*/i.test(
        clean
      )
    );
  }

  private extractKickedTargetFromNotice(text: string, roomId?: string): string | null {
    const clean = this.normalizeKickNoticeText(text);
    if (!clean) return null;
    const isGenericToken = (tok: string) =>
      /^(?:from|by|out|off|in|up|back|the|a|an|room|channel|user|target|member|player|account|akun|someone|anyone|everyone|nobody|me|you|us|them|him|her|it|all|oleh|dari|ke|not|never|also|just|already|has|was|been|being|is|are|will|would|could|should|may|might|can|to)$/i.test(
        tok
      );
    const stripToken = (raw: string) =>
      raw
        .replace(/\[\d+\]$/, '')
        .replace(/^[@"'`(<\[*:]+|["'`>)\],.!;:]+$/g, '')
        .trim();

    const mTargetFirst = clean.match(
      /(?:^|\s|\]|\*|[:=])\s*[@"'`(<\[*]*([a-z0-9_.-]{2,32})(?:\[\d+\])?["'`>)\]]*\s+(?:has\s+(?:already\s+)?been\s+kicked|was(?:\s+already)?\s+kicked|is\s+kicked|kicked\s+from|kicked\s+by|kicked\s+out|has\s+(?:already\s+)?been\s+booted|was(?:\s+already)?\s+booted|booted\s+from|booted\s+by|booted\s+out|voted\s+off|telah\s+di[- ]?kick|berhasil\s+di[- ]?kick|sudah\s+di[- ]?kick|telah\s+dikeluarkan|berhasil\s+dikeluarkan|sudah\s+dikeluarkan|terkick)\b/i
    );
    if (mTargetFirst?.[1]) {
      const cand = stripToken(mTargetFirst[1]);
      if (cand && !isGenericToken(cand)) {
        const matched = this.findKickedTargetMatch(cand, roomId);
        if (matched) return matched;
      }
    }
    const mActorKickedTarget = clean.match(
      /\bkicked\s+[@"'`(<\[*]*([a-z0-9_.-]{2,32})(?:\[\d+\])?["'`>)\]]*(?=\s|$|[.,!;:])/i
    );
    if (mActorKickedTarget?.[1]) {
      const cand = stripToken(mActorKickedTarget[1]);
      if (cand && !isGenericToken(cand)) {
        const matched = this.findKickedTargetMatch(cand, roomId);
        if (matched) return matched;
      }
    }
    // Strip kicker ("by <user>" / "oleh <user>") and room ("from <room>" / "di room <room>") clauses
    // so fallback scanning never marks the kicker or room name as kicked.
    const sanitized = clean
      .replace(/\b(?:kicked|booted|di[- ]?kick)\s+(?:by|oleh)\s+["'`*]*[@a-z0-9_.-]{2,34}(?:\[\d+\])?["'`*]*/gi, ' ')
      .replace(/\b(?:by|oleh)\s+["'`*]*[@a-z0-9_.-]{2,34}(?:\[\d+\])?["'`*]*/gi, ' ')
      .replace(/\b(?:from|dari)\s+(?:(?:the\s+)?room\s+)?["'`*]*[@a-z0-9_.-]{2,64}["'`*]*/gi, ' ')
      .replace(/\bdi\s+room\s+["'`*]*[@a-z0-9_.-]{2,64}["'`*]*/gi, ' ')
      .trim();
    return sanitized ? this.extractKnownTargetFromText(sanitized, roomId, true) : null;
  }

  private isRoomEnteredNotice(text: string, sender = ''): boolean {
    const clean = this.cleanNoticeText(text);
    if (!clean) return false;
    if (/\b(has\s+been\s+kicked|was\s+kicked|is\s+kicked|kicked\s+from|telah\s+dikick)\b/i.test(clean)) {
      return false;
    }
    if (
      /\b(has\s+entered|entered\s+(?:the\s+)?room|has\s+joined|joined\s+(?:the\s+)?room|masuk\s+(?:ke\s+)?room|telah\s+masuk|user_joined|member_joined|room_join)\b/i.test(
        clean
      )
    ) {
      return true;
    }
    if (
      /(?:^|\s|\]|\*)[a-z0-9_.-]{2,32}(?:\s*[\[(][^\])]{1,16}[\])])?\s+(?:has\s+)?(?:entered|joined)\b/i.test(
        clean
      )
    ) {
      return true;
    }
    const senderLower = sender.trim().toLowerCase();
    if (
      (senderLower === 'room' || senderLower === 'system' || senderLower === 'server') &&
      /\b(entered|joined|masuk)\b/i.test(clean)
    ) {
      return true;
    }
    return false;
  }

  private extractEnteredUsername(text: string, sender = ''): string | null {
    const clean = this.cleanNoticeText(text).replace(
      /\s*[\[(][^\])\n]{1,16}[\])]\s*(?=(?:has\s+entered|entered(?:\s+(?:the\s+)?room)?|has\s+joined|joined(?:\s+(?:the\s+)?room)?|masuk\s+(?:ke\s+)?room|telah\s+masuk)\b)/i,
      ' '
    );
    const match = clean.match(
      /(?:^|\s|\]|\*)([a-z0-9_.-]{2,32})\s+(?:has\s+entered|entered(?:\s+(?:the\s+)?room)?|has\s+joined|joined(?:\s+(?:the\s+)?room)?|masuk\s+(?:ke\s+)?room|telah\s+masuk)\b/i
    );
    if (match?.[1]) return match[1].trim();
    const senderClean = sender.trim();
    if (
      senderClean &&
      senderClean.toLowerCase() !== 'room' &&
      senderClean.toLowerCase() !== 'system' &&
      senderClean.toLowerCase() !== 'server' &&
      /^[a-z0-9_.-]{2,32}$/i.test(senderClean)
    ) {
      return senderClean;
    }
    return null;
  }

  private isRoomLeftNotice(text: string, sender = ''): boolean {
    const clean = this.cleanNoticeText(text);
    if (!clean) return false;
    if (this.isRoomKickedNotice(clean)) return false;
    if (
      /\b(has\s+left|left\s+(?:the\s+)?room|has\s+exited|exited\s+(?:the\s+)?room|telah\s+keluar|keluar\s+(?:dari\s+)?room|user_left|member_left|room_leave)\b/i.test(
        clean
      )
    ) {
      return true;
    }
    if (/(?:^|\s|\]|\*)[a-z0-9_.-]{2,32}(?:\s*[\[(][^\])]{1,16}[\])])?\s+(?:has\s+)?(?:left|exited)\b/i.test(clean)) {
      return true;
    }
    const senderLower = sender.trim().toLowerCase();
    if (
      (senderLower === 'room' || senderLower === 'system' || senderLower === 'server') &&
      /\b(left|exited|keluar)\b/i.test(clean)
    ) {
      return true;
    }
    return false;
  }

  private extractLeftUsername(text: string, sender = ''): string | null {
    const clean = this.cleanNoticeText(text).replace(
      /\s*[\[(][^\])\n]{1,16}[\])]\s*(?=(?:has\s+left|left(?:\s+(?:the\s+)?room)?|has\s+exited|exited(?:\s+(?:the\s+)?room)?|telah\s+keluar|keluar(?:\s+(?:dari\s+)?room)?)\b)/i,
      ' '
    );
    const match = clean.match(
      /(?:^|\s|\]|\*)([a-z0-9_.-]{2,32})\s+(?:has\s+left|left(?:\s+(?:the\s+)?room)?|has\s+exited|exited(?:\s+(?:the\s+)?room)?|telah\s+keluar|keluar(?:\s+(?:dari\s+)?room)?)\b/i
    );
    if (match?.[1]) return match[1].trim();
    const senderClean = sender.trim();
    if (
      senderClean &&
      senderClean.toLowerCase() !== 'room' &&
      senderClean.toLowerCase() !== 'system' &&
      senderClean.toLowerCase() !== 'server' &&
      /^[a-z0-9_.-]{2,32}$/i.test(senderClean)
    ) {
      return senderClean;
    }
    return null;
  }

  private handleGuardUserLeftNotice(
    sourceAcc: InternalAccount,
    roomId: string,
    text: string,
    sender: string
  ): void {
    const guardAcc = this.guardAccount;
    if (this.destroyed || !guardAcc || guardAcc.phase !== 'ready') return;
    const guardRoom = (
      guardAcc.activeRoom ||
      Array.from(guardAcc.joinedRooms)[0] ||
      Array.from(guardAcc.desiredRooms)[0] ||
      this.guardRoomId
    ).trim();
    if (!guardRoom) return;

    const incomingRoomLower = roomId.trim().toLowerCase();
    if (
      sourceAcc !== guardAcc &&
      incomingRoomLower &&
      incomingRoomLower !== 'unknown' &&
      incomingRoomLower !== 'system' &&
      incomingRoomLower !== 'room' &&
      incomingRoomLower !== guardRoom.toLowerCase()
    ) {
      return;
    }

    const cleanText = this.cleanNoticeText(text);
    const leftActor = this.extractLeftUsername(cleanText, sender);
    if (!leftActor) return;
    const actorLower = leftActor.toLowerCase();
    if (actorLower === guardAcc.username.trim().toLowerCase()) return;

    // Reset cooldown & roster cache immediately so fast-roll re-entries trigger instant kick
    this.guardKickAttemptedAtByUser.delete(actorLower);
    this.guardRecentEnterKickAtByUser.delete(actorLower);
    this.guardLastRosterLower.delete(actorLower);
    this.guardForceKickEnteredUsers.delete(actorLower);
    const prevLen = this.guardRoomUsers.length;
    if (prevLen > 0) {
      this.guardRoomUsers = this.guardRoomUsers.filter(
        (u) => u.username.toLowerCase() !== actorLower
      );
      if (this.guardRoomUsers.length !== prevLen) {
        this.guardListEpoch += 1;
        this.scheduleFastEmit(20);
      }
    }
  }

  private dispatchGuardKickPacket(
    acc: InternalAccount,
    roomId: string,
    target: string
  ): boolean {
    const cleanTarget = target.trim();
    const lower = cleanTarget.toLowerCase();
    if (!cleanTarget || acc.phase !== 'ready' || !acc.udpSocket || !acc.udpSessionId || !acc.sessionKey) {
      return false;
    }
    try {
      this.guardKickAttemptedAtByUser.set(lower, Date.now());
      this.guardLastKickSentPerfMs = getPerfNow();
      this.recordKickAttempt(acc, roomId, cleanTarget);
      const kickBody = encodeKickCommandBody({
        roomId,
        initiator: acc.userId || acc.username,
        target: cleanTarget,
      });
      this.sendAuthenticatedFrame({
        acc,
        opcode: MIGPY_OPCODES.OP_KICK,
        bodyFieldNumber: 20,
        bodyBytes: kickBody,
        reliable: true,
        roomId,
        frameType: 'OP_KICK',
        logPayload: { roomId, target: cleanTarget, role: 'guard' },
      });
      acc.kicksSent += 1;
      return true;
    } catch (err) {
      acc.lastError = (err as Error).message;
      return false;
    }
  }

  private scheduleGuardKickVerify(acc: InternalAccount, roomId: string): void {
    if (
      this.destroyed ||
      this.guardAccount !== acc ||
      acc.phase !== 'ready' ||
      (this.guardTargets.length === 0 && this.guardForceKickEnteredUsers.size === 0)
    ) {
      return;
    }
    if (this.guardVerifyTimer) {
      clearTimeout(this.guardVerifyTimer);
    }
    const verifyDelayMs = Math.max(950, Math.min(2500, Math.floor(this.guardKickDelayMs) + 700));
    this.guardVerifyTimer = setTimeout(() => {
      this.guardVerifyTimer = null;
      if (this.destroyed || this.guardAccount !== acc || acc.phase !== 'ready') return;
      if (this.guardTargets.length === 0 && this.guardForceKickEnteredUsers.size === 0) return;
      void this.fetchGuardRoomUsers(roomId).catch(() => {});
    }, verifyDelayMs);
  }

  private handleGuardUserEnteredNotice(
    sourceAcc: InternalAccount,
    roomId: string,
    text: string,
    sender: string
  ): void {
    const guardAcc = this.guardAccount;
    if (this.destroyed || !guardAcc || guardAcc.phase !== 'ready') return;

    const inRoom =
      Boolean(guardAcc.activeRoom) ||
      guardAcc.joinedRooms.size > 0 ||
      guardAcc.desiredRooms.size > 0;
    if (!inRoom) return;

    const guardRoom = (
      guardAcc.activeRoom ||
      Array.from(guardAcc.joinedRooms)[0] ||
      Array.from(guardAcc.desiredRooms)[0] ||
      this.guardRoomId
    ).trim();
    if (!guardRoom) return;

    const incomingRoomLower = roomId.trim().toLowerCase();
    // Allow troop socket if room matches, is unknown/system/room, or troop socket is in guardRoom
    if (
      sourceAcc !== guardAcc &&
      incomingRoomLower &&
      incomingRoomLower !== 'unknown' &&
      incomingRoomLower !== 'system' &&
      incomingRoomLower !== 'room' &&
      incomingRoomLower !== guardRoom.toLowerCase()
    ) {
      const sourceInGuardRoom =
        sourceAcc.activeRoom?.toLowerCase() === guardRoom.toLowerCase() ||
        Array.from(sourceAcc.joinedRooms).some((r) => r.toLowerCase() === guardRoom.toLowerCase());
      if (!sourceInGuardRoom || Array.from(this.rooms.keys()).some((r) => r.toLowerCase() === incomingRoomLower)) {
        return;
      }
    }

    const guardLower = guardAcc.username.trim().toLowerCase();
    const senderLower = sender.trim().toLowerCase();
    const cleanText = this.cleanNoticeText(text);
    const textLower = cleanText.toLowerCase();
    const enteredActor = this.extractEnteredUsername(cleanText, sender);
    const actorLower = enteredActor?.toLowerCase() ?? '';

    if (
      (actorLower && actorLower === guardLower) ||
      (!actorLower && (senderLower === guardLower || textLower === guardLower || textLower.startsWith(`${guardLower} `)))
    ) {
      return;
    }

    const nowPerf = getPerfNow();
    let kickedImmediately = false;
    let isFilteredActor = false;

    // 1. ZERO-DELAY KICK-FIRST PATH: dispatch OP_KICK before any logging, snapshot serialization, or REST scan
    if (this.guardAutoKickOnEnter && enteredActor) {
      isFilteredActor = this.guardFilters.some((f) => f.toLowerCase() === actorLower);
      const lastEnterKickPerf = this.guardRecentEnterKickAtByUser.get(actorLower) ?? -1000;
      const isMultiSocketDup = nowPerf - lastEnterKickPerf < 20;

      if (!isFilteredActor) {
        this.guardDismissedAutoTargets.delete(actorLower);
        if (!this.guardTargets.some((t) => t.toLowerCase() === actorLower)) {
          this.guardTargets = [...this.guardTargets, enteredActor];
          this.guardListEpoch += 1;
        }
      } else {
        // Username in List Filter still performed entered -> track & kick anyway
        this.guardForceKickEnteredUsers.set(actorLower, enteredActor);
      }
      if (this.guardRoomUsers.some((u) => u.username.toLowerCase() === actorLower)) {
        this.guardRoomUsers = this.guardRoomUsers.filter(
          (u) => u.username.toLowerCase() !== actorLower
        );
        this.guardListEpoch += 1;
      }

      if (!isMultiSocketDup) {
        // Clear prior cooldown so fast-roll re-entries never wait 800ms
        this.guardKickAttemptedAtByUser.delete(actorLower);
        this.guardLastRosterLower.delete(actorLower);

        const kickDelayMs = Math.max(0, Math.min(30_000, Math.floor(this.guardKickDelayMs)));
        const sinceLastKickPerf = nowPerf - this.guardLastKickSentPerfMs;

        if (kickDelayMs === 0 || sinceLastKickPerf >= kickDelayMs) {
          this.guardRecentEnterKickAtByUser.set(actorLower, nowPerf);
          kickedImmediately = this.dispatchGuardKickPacket(guardAcc, guardRoom, enteredActor);
          if (kickedImmediately) {
            this.scheduleGuardKickVerify(guardAcc, guardRoom);
          } else {
            void this.kickGuardTargets(guardRoom);
          }
        } else {
          this.guardRecentEnterKickAtByUser.set(actorLower, nowPerf);
          void this.kickGuardTargets(guardRoom);
        }
      }
    }

    // 2. Deduplicate identical log + REST rescan storms when 10+ sockets see the same join packet
    const scanKey = actorLower || textLower.slice(0, 48);
    const lastScanPerf = this.guardRecentAutoScanAtByActor.get(scanKey) ?? -1000;
    const shouldLogAndScan = sourceAcc === guardAcc || nowPerf - lastScanPerf >= 120;

    if (shouldLogAndScan) {
      this.guardRecentAutoScanAtByActor.set(scanKey, nowPerf);
      this.addLog({
        direction: 'recv',
        accountId: 'guard',
        username: guardAcc.username,
        channel: 'APP_FRAME',
        frameType: 'GUARD_HAS_ENTERED_DETECTED',
        payload: {
          roomId: guardRoom,
          sourceAccount: sourceAcc.username,
          enteredUser: enteredActor || undefined,
          text: cleanText,
        },
      });
      void this.triggerGuardAutoListUser(guardRoom, enteredActor);
    }

    this.scheduleFastEmit(16);
  }

  private guardPendingEnteredHint: string | null = null;

  private async triggerGuardAutoListUser(
    roomId: string,
    enteredHint?: string | null
  ): Promise<void> {
    if (enteredHint) {
      this.guardPendingEnteredHint = enteredHint;
    }
    if (this.guardAutoScanInFlight) {
      this.guardPendingAutoRescan = true;
      return;
    }
    this.guardAutoScanInFlight = true;
    try {
      while (!this.destroyed && this.guardAccount && this.guardAccount.phase === 'ready') {
        this.guardPendingAutoRescan = false;
        const hint = this.guardPendingEnteredHint;
        this.guardPendingEnteredHint = null;
        const activeRoom = (
          this.guardAccount.activeRoom ||
          Array.from(this.guardAccount.joinedRooms)[0] ||
          Array.from(this.guardAccount.desiredRooms)[0] ||
          roomId ||
          this.guardRoomId
        ).trim();
        if (!activeRoom) break;
        try {
          await this.fetchGuardRoomUsers(activeRoom, { skipNoChangeEmit: true });
          if (hint && !this.destroyed && this.guardAccount?.phase === 'ready') {
            const hintLower = hint.toLowerCase();
            const knownAlready =
              this.guardRoomUsers.some((u) => u.username.toLowerCase() === hintLower) ||
              this.guardTargets.some((t) => t.toLowerCase() === hintLower) ||
              this.guardFilters.some((f) => f.toLowerCase() === hintLower);
            if (!knownAlready) {
              await waitPreciseMs(
                80,
                () => this.destroyed || !this.guardAccount || this.guardAccount.phase !== 'ready'
              );
              if (!this.destroyed && this.guardAccount?.phase === 'ready') {
                await this.fetchGuardRoomUsers(activeRoom, { skipNoChangeEmit: true });
              }
            }
          }
        } catch (err) {
          if (this.guardAccount && !this.destroyed) {
            this.guardAccount.lastError = (err as Error).message;
          }
        }
        if (!this.guardPendingAutoRescan) break;
      }
    } finally {
      this.guardAutoScanInFlight = false;
      if (!this.destroyed) {
        this.scheduleFastEmit(20);
      }
    }
  }

  private processGuardIdenticalUsernames(): string[] {
    const filterSet = new Set(this.guardFilters.map((f) => f.toLowerCase()));
    const guardSelfLower = this.guardAccount?.username.trim().toLowerCase() ?? '';
    const existingTargetSet = new Set(this.guardTargets.map((t) => t.toLowerCase()));

    const templateCounts = new Map<string, number>();
    const addCount = (uname: string) => {
      const lower = uname.trim().toLowerCase();
      if (!lower || lower === guardSelfLower) return;
      const tpl = this.normalizeGuardIdenticalTemplate(uname);
      if (!tpl) return;
      templateCounts.set(tpl, (templateCounts.get(tpl) ?? 0) + 1);
    };

    for (const u of this.guardRoomUsers) {
      addCount(u.username);
    }
    for (const t of this.guardTargets) {
      addCount(t);
    }

    for (const [tpl, count] of templateCounts.entries()) {
      if (count >= 2) {
        this.guardKnownIdenticalTemplates.add(tpl);
      }
    }

    const newlyTargeted: string[] = [];
    const remainingUsers: RoomParticipant[] = [];
    const nextTargets = [...this.guardTargets];

    for (const u of this.guardRoomUsers) {
      const lower = u.username.trim().toLowerCase();
      if (!lower) continue;
      if (existingTargetSet.has(lower)) {
        continue;
      }
      if (
        lower !== guardSelfLower &&
        !filterSet.has(lower) &&
        !this.guardDismissedAutoTargets.has(lower)
      ) {
        const tpl = this.normalizeGuardIdenticalTemplate(u.username);
        const isIdentical =
          Boolean(tpl) &&
          ((templateCounts.get(tpl!) ?? 0) >= 2 || this.guardKnownIdenticalTemplates.has(tpl!));
        if (isIdentical) {
          existingTargetSet.add(lower);
          nextTargets.push(u.username);
          newlyTargeted.push(u.username);
          continue;
        }
      }
      remainingUsers.push(u);
    }

    this.guardRoomUsers = remainingUsers;
    this.guardTargets = nextTargets;
    return newlyTargeted;
  }

  public async kickGuardTargets(roomIdRaw?: string, force = false): Promise<GuardState> {
    const acc = this.guardAccount;
    if (!acc || !acc.token || acc.phase !== 'ready') {
      return this.getGuardSnapshot();
    }

    const joinedRoom = (
      acc.activeRoom ||
      Array.from(acc.joinedRooms)[0] ||
      (this.guardAutoKickOnEnter ? Array.from(acc.desiredRooms)[0] : '') ||
      ''
    ).trim();
    const roomId = (joinedRoom || roomIdRaw || this.guardRoomId).trim();
    if (!roomId) return this.getGuardSnapshot();
    if (!joinedRoom && !force) {
      return this.getGuardSnapshot();
    }

    if (force) {
      this.guardKickAttemptedAtByUser.clear();
    }

    if (this.guardKickInFlight) {
      this.guardPendingKick = true;
      if (force) {
        this.guardPendingForceKick = true;
      }
      return this.getGuardSnapshot();
    }

    this.guardKickInFlight = true;
    try {
      let forceCurrent = force;
      while (!this.destroyed && this.guardAccount === acc && acc.phase === 'ready') {
        this.guardPendingKick = false;
        this.guardPendingForceKick = false;
        const filterSet = new Set(this.guardFilters.map((f) => f.toLowerCase()));
        const guardSelfLower = acc.username.trim().toLowerCase();
        const combinedCandidates: string[] = [];
        const seenLower = new Set<string>();
        for (const target of this.guardTargets) {
          const clean = target.trim();
          const lower = clean.toLowerCase();
          if (!lower || lower === guardSelfLower || filterSet.has(lower) || seenLower.has(lower)) {
            continue;
          }
          seenLower.add(lower);
          combinedCandidates.push(clean);
        }
        for (const [lower, enteredName] of this.guardForceKickEnteredUsers.entries()) {
          if (!lower || lower === guardSelfLower || seenLower.has(lower)) continue;
          seenLower.add(lower);
          combinedCandidates.push(enteredName);
        }

        const retryCooldownMs = Math.max(800, Math.min(10_000, Math.floor(this.guardKickDelayMs)));
        const nowMs = Date.now();
        const dueTargets = combinedCandidates.filter((target) => {
          const lower = target.trim().toLowerCase();
          if (forceCurrent) return true;
          const lastAttemptAt = this.guardKickAttemptedAtByUser.get(lower) ?? 0;
          return nowMs - lastAttemptAt >= retryCooldownMs;
        });

        for (let i = 0; i < dueTargets.length; i++) {
          if (this.destroyed || this.guardAccount !== acc || acc.phase !== 'ready') break;
          const target = dueTargets[i];
          const lower = target.trim().toLowerCase();
          const stillActive =
            this.guardTargets.some((t) => t.toLowerCase() === lower) ||
            this.guardForceKickEnteredUsers.has(lower);
          if (!stillActive) continue;

          this.dispatchGuardKickPacket(acc, roomId, target);

          const kickDelayMs = Math.max(0, Math.min(30_000, Math.floor(this.guardKickDelayMs)));
          if (kickDelayMs > 0 && i < dueTargets.length - 1) {
            await waitPreciseMs(
              kickDelayMs,
              () => this.destroyed || this.guardAccount !== acc || acc.phase !== 'ready'
            );
          }
        }

        forceCurrent = this.guardPendingForceKick;
        if (!this.guardPendingKick) break;
      }

      this.scheduleGuardKickVerify(acc, roomId);
    } finally {
      this.guardKickInFlight = false;
    }

    this.scheduleFastEmit(16);
    return this.getGuardSnapshot();
  }

  private computeGuardStateSig(): string {
    const joined = this.guardAccount ? Array.from(this.guardAccount.joinedRooms).join(',') : '';
    const active = this.guardAccount?.activeRoom ?? '';
    let userSig = '';
    for (let i = 0; i < this.guardRoomUsers.length; i++) {
      userSig += (i ? '\n' : '') + this.guardRoomUsers[i].username;
    }
    return `${active}|${joined}|${this.guardRoomUsers.length}|${userSig}|${this.guardTargets.join(',')}|${this.guardFilters.join(',')}`;
  }

  public async fetchGuardRoomUsers(
    roomIdRaw?: string,
    opts?: {
      silentError?: boolean;
      detectNewcomers?: boolean;
      skipNoChangeEmit?: boolean;
      skipEmit?: boolean;
    }
  ): Promise<GuardState> {
    const requestedRoom = (roomIdRaw ?? this.guardRoomId).trim();
    const resolvedRoom = this.resolveRoomIdFromActiveSockets(requestedRoom);
    const roomId = resolvedRoom || requestedRoom;
    if (!roomId) throw new Error('Nama Channel Guard wajib diisi.');
    if (
      requestedRoom &&
      (!/^\d+$/.test(requestedRoom) || !this.guardRoomId || /^\d+$/.test(this.guardRoomId))
    ) {
      this.guardRoomId = requestedRoom;
    }

    const isWatcherCall = Boolean(opts?.detectNewcomers && opts?.silentError);
    if (isWatcherCall && this.guardWatcherFetchInFlight) {
      return this.getGuardSnapshot();
    }

    const authCandidates: InternalAccount[] = [];
    const seenCandidateIds = new Set<string>();
    const pushCandidate = (a: InternalAccount | null | undefined) => {
      if (!a || !a.token || seenCandidateIds.has(a.id)) return;
      seenCandidateIds.add(a.id);
      authCandidates.push(a);
    };
    if (this.guardAccount?.phase === 'ready') {
      pushCandidate(this.guardAccount);
    }
    for (const a of this.accounts.values()) {
      if (a.phase === 'ready' && this.isAccountInRoom(a, roomId)) {
        pushCandidate(a);
      }
    }
    for (const a of this.accounts.values()) {
      if (a.phase === 'ready') {
        pushCandidate(a);
      }
    }
    pushCandidate(this.guardAccount);
    for (const a of this.accounts.values()) {
      pushCandidate(a);
    }
    if (authCandidates.length === 0) {
      throw new Error('Login Guard terlebih dahulu untuk mengambil list user.');
    }

    const reqSessionSeq = this.guardSessionSeq;
    const reqWatcherEpoch = this.guardWatcherEpoch;
    const isManualListRefresh = !opts?.silentError && !opts?.detectNewcomers;
    if (isManualListRefresh) {
      this.guardDismissedAutoTargets.clear();
    }
    const prevStateSig = opts?.skipNoChangeEmit ? this.computeGuardStateSig() : '';

    const wireCandidates = this.buildRoomIdWireCandidates(requestedRoom, resolvedRoom);
    let lastError = `Gagal mengambil user channel guard "${requestedRoom || roomId}".`;
    this.guardLastFetchRateLimited = false;
    const attemptTimeoutMs = isWatcherCall ? 3500 : 4500;

    if (isWatcherCall) {
      this.guardWatcherFetchInFlight = true;
    }
    try {
      for (const wireRoomId of wireCandidates) {
        const url = `${this.config.restBaseUrl}/v1/rooms/${encodeURIComponent(wireRoomId)}/users`;
        let shouldTryNextWireCandidate = false;

        for (const authAcc of authCandidates.slice(0, 3)) {
          if (!authAcc.token) continue;
          let retriedAuth = false;
          while (true) {
            const controller = new AbortController();
            const timer = setTimeout(() => controller.abort(), attemptTimeoutMs);
            try {
              const res = await fetch(url, {
                method: 'GET',
                headers: buildRestAuthHeaders({
                  token: authAcc.token,
                  tokenType: authAcc.tokenType,
                  cookies: authAcc.loginCookies,
                  loginHeaders: authAcc.loginHeaders,
                  hasJsonBody: false,
                }),
                signal: controller.signal,
              });
              if (res.status === 429) {
                this.guardLastFetchRateLimited = true;
              }
              const body = (await res.json()) as Record<string, unknown>;
              const dataObj = (body.data && typeof body.data === 'object' && !Array.isArray(body.data)
                ? body.data
                : {}) as Record<string, unknown>;
              if (!res.ok) {
                if ((res.status === 401 || res.status === 403) && !retriedAuth) {
                  retriedAuth = true;
                  clearTimeout(timer);
                  const ok = await this.ensureAccountSessionFresh(authAcc, { force: true });
                  if (ok && authAcc.token) continue;
                }
                lastError =
                  typeof body.message === 'string' && body.message.trim()
                    ? body.message.trim()
                    : typeof dataObj.message === 'string' && dataObj.message.trim()
                      ? dataObj.message.trim()
                      : `HTTP ${res.status} saat mengambil user channel guard "${requestedRoom || roomId}".`;
                if (res.status === 404 || res.status === 400) {
                  shouldTryNextWireCandidate = true;
                  break;
                }
                break;
              }
              if (
                this.destroyed ||
                this.guardSessionSeq !== reqSessionSeq ||
                (opts?.detectNewcomers && this.guardWatcherEpoch !== reqWatcherEpoch)
              ) {
                return this.getGuardSnapshot();
              }
              this.mergeRestSessionState(authAcc, res.headers, dataObj);

              const { roomId: serverRoomId } = this.extractCanonicalRoomIdFromRest(body, wireRoomId);
              if (serverRoomId) {
                this.rememberCanonicalRoomId(requestedRoom || roomId, serverRoomId);
                if (wireRoomId !== serverRoomId) {
                  this.rememberCanonicalRoomId(wireRoomId, serverRoomId);
                }
              }

              const rawUsers = this.extractRoomUsersArray(body) ?? [];
              const seenGuardLower = new Set<string>();
              const participants: RoomParticipant[] = [];
              for (let i = 0; i < rawUsers.length; i++) {
                const raw = rawUsers[i];
                const username = this.extractRoomUserName(raw);
                if (!username) continue;
                const u = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
                const l = username.toLowerCase();
                if (seenGuardLower.has(l)) continue;
                seenGuardLower.add(l);
                participants.push({
                  username,
                  role: typeof u.role === 'string' || typeof u.role === 'number' ? u.role : undefined,
                  level: typeof u.level === 'number' ? u.level : typeof u.userLevel === 'number' ? u.userLevel : undefined,
                  status: typeof u.status === 'string' ? u.status : undefined,
                  badge: typeof u.badge === 'string' ? u.badge : undefined,
                });
              }
              participants.sort((a, b) => compareUsernames(a.username, b.username));

              const effectiveRoomId = serverRoomId || wireRoomId || roomId;
              const presentLowerSet = new Set(participants.map((p) => p.username.toLowerCase()));
              if (this.guardAccount) {
                const guardLower = this.guardAccount.username.trim().toLowerCase();
                const wantsRoom = Array.from(this.guardAccount.desiredRooms).some(
                  (r) =>
                    this.roomsLooselyMatch(r, effectiveRoomId) ||
                    this.roomsLooselyMatch(r, requestedRoom)
                );
                if (wantsRoom && presentLowerSet.has(guardLower)) {
                  this.guardAccount.joinedRooms.add(effectiveRoomId);
                  if (!this.guardAccount.activeRoom) {
                    this.guardAccount.activeRoom =
                      requestedRoom && !/^\d+$/.test(requestedRoom) ? requestedRoom : effectiveRoomId;
                  }
                }
                if (opts?.detectNewcomers && this.guardRosterSeeded) {
                  const filterSet = new Set(this.guardFilters.map((f) => f.toLowerCase()));
                  const targetSet = new Set(this.guardTargets.map((t) => t.toLowerCase()));
                  const newcomers = participants.filter((p) => {
                    const l = p.username.toLowerCase();
                    return l !== guardLower && !this.guardLastRosterLower.has(l);
                  });
                  for (const newcomer of newcomers) {
                    const lowerNew = newcomer.username.toLowerCase();
                    this.guardKickAttemptedAtByUser.delete(lowerNew);
                    this.guardDismissedAutoTargets.delete(lowerNew);
                    this.addLog({
                      direction: 'recv',
                      accountId: 'guard',
                      username: this.guardAccount.username,
                      channel: 'REST',
                      frameType: 'GUARD_HAS_ENTERED_DETECTED',
                      payload: {
                        roomId: effectiveRoomId,
                        sourceAccount: 'fast_list_user',
                        enteredUser: newcomer.username,
                        text: `${newcomer.username} has entered`,
                      },
                    });
                    if (this.guardAutoKickOnEnter) {
                      if (!filterSet.has(lowerNew) && !targetSet.has(lowerNew)) {
                        targetSet.add(lowerNew);
                        this.guardTargets = [...this.guardTargets, newcomer.username];
                        this.guardListEpoch += 1;
                      } else if (filterSet.has(lowerNew)) {
                        this.guardForceKickEnteredUsers.set(lowerNew, newcomer.username);
                      }
                    }
                  }
                }
                for (const lowerForced of Array.from(this.guardForceKickEnteredUsers.keys())) {
                  const lastTryAt = this.guardKickAttemptedAtByUser.get(lowerForced) ?? 0;
                  if (!presentLowerSet.has(lowerForced) && Date.now() - lastTryAt > 600) {
                    this.guardForceKickEnteredUsers.delete(lowerForced);
                  }
                }
                this.guardLastRosterLower = presentLowerSet;
                this.guardRosterSeeded = true;
              }

              const activeTargetSet = new Set(this.guardTargets.map((t) => t.toLowerCase()));
              this.guardRoomUsers = participants.filter(
                (p) => !activeTargetSet.has(p.username.toLowerCase())
              );

              this.processGuardIdenticalUsernames();

              if (!opts?.skipEmit) {
                const nextStateSig = opts?.skipNoChangeEmit ? this.computeGuardStateSig() : '';
                if (!opts?.skipNoChangeEmit || nextStateSig !== prevStateSig) {
                  this.scheduleFastEmit(16);
                }
              }

              if (
                this.guardAccount?.phase === 'ready' &&
                (this.guardTargets.length > 0 || this.guardForceKickEnteredUsers.size > 0)
              ) {
                void this.kickGuardTargets(effectiveRoomId);
              }

              return this.getGuardSnapshot();
            } catch (err) {
              lastError = err instanceof Error && err.name === 'AbortError'
                ? 'Timeout mengambil list user channel guard.'
                : (err as Error).message;
              break;
            } finally {
              clearTimeout(timer);
            }
          }
          if (shouldTryNextWireCandidate) break;
        }
        if (!shouldTryNextWireCandidate) break;
      }
    } finally {
      if (isWatcherCall) {
        this.guardWatcherFetchInFlight = false;
      }
    }

    if (opts?.silentError) {
      return this.getGuardSnapshot();
    }
    throw new Error(lastError);
  }

  public updateGuardLists(patch: {
    roomId?: string;
    kickDelayMs?: number;
    targets?: string[];
    filters?: string[];
    autoKickOnEnter?: boolean;
  }): GuardState {
    this.guardListEpoch += 1;
    const prevTargetSet = new Set(this.guardTargets.map((t) => t.toLowerCase()));
    if (typeof patch.roomId === 'string') {
      this.guardRoomId = patch.roomId.trim();
    }
    if (typeof patch.kickDelayMs === 'number' && Number.isFinite(patch.kickDelayMs)) {
      this.guardKickDelayMs = Math.max(0, Math.min(30_000, Math.floor(patch.kickDelayMs)));
    }
    if (typeof patch.autoKickOnEnter === 'boolean') {
      this.guardAutoKickOnEnter = patch.autoKickOnEnter;
    }
    if (Array.isArray(patch.filters)) {
      const seen = new Set<string>();
      const cleanFilters: string[] = [];
      for (const item of patch.filters) {
        const trimmed = String(item).trim();
        const lower = trimmed.toLowerCase();
        if (trimmed && !seen.has(lower)) {
          seen.add(lower);
          cleanFilters.push(trimmed);
        }
      }
      this.guardFilters = cleanFilters;
      if (cleanFilters.length === 0) {
        this.guardKnownIdenticalTemplates.clear();
        this.guardForceKickEnteredUsers.clear();
      } else {
        const nextFilterSet = new Set(cleanFilters.map((f) => f.toLowerCase()));
        for (const lowerForced of Array.from(this.guardForceKickEnteredUsers.keys())) {
          if (!nextFilterSet.has(lowerForced)) {
            this.guardForceKickEnteredUsers.delete(lowerForced);
          }
        }
      }
    }
    if (Array.isArray(patch.targets)) {
      const seen = new Set<string>();
      const filterSet = new Set(this.guardFilters.map((f) => f.toLowerCase()));
      const guardSelfLower = this.guardAccount?.username.trim().toLowerCase() ?? '';
      const cleanTargets: string[] = [];
      for (const item of patch.targets) {
        const trimmed = String(item).trim();
        const lower = trimmed.toLowerCase();
        if (!trimmed || seen.has(lower) || filterSet.has(lower) || lower === guardSelfLower) {
          continue;
        }
        seen.add(lower);
        cleanTargets.push(trimmed);
      }
      this.guardTargets = cleanTargets;
      const targetSet = new Set(this.guardTargets.map((t) => t.toLowerCase()));
      this.guardRoomUsers = this.guardRoomUsers.filter(
        (u) => !targetSet.has(u.username.toLowerCase())
      );
      for (const prevTarget of prevTargetSet) {
        if (!targetSet.has(prevTarget)) {
          this.guardKickAttemptedAtByUser.delete(prevTarget);
          this.guardDismissedAutoTargets.add(prevTarget);
        }
      }
      for (const t of cleanTargets) {
        const tl = t.toLowerCase();
        this.guardDismissedAutoTargets.delete(tl);
        if (!prevTargetSet.has(tl)) {
          this.guardKickAttemptedAtByUser.delete(tl);
        }
      }
      if (cleanTargets.length === 0 && prevTargetSet.size > 0) {
        this.guardKnownIdenticalTemplates.clear();
        for (const u of this.guardRoomUsers) {
          if (this.normalizeGuardIdenticalTemplate(u.username)) {
            this.guardDismissedAutoTargets.add(u.username.toLowerCase());
          }
        }
      }
    }
    if (this.guardFilters.length > 0 && this.guardTargets.length > 0) {
      const filterSet = new Set(this.guardFilters.map((f) => f.toLowerCase()));
      this.guardTargets = this.guardTargets.filter((t) => !filterSet.has(t.toLowerCase()));
    }
    const addedNewTarget =
      Array.isArray(patch.targets) &&
      this.guardTargets.some((t) => !prevTargetSet.has(t.toLowerCase()));
    if (
      addedNewTarget &&
      this.guardAccount?.phase === 'ready' &&
      (this.guardAccount.activeRoom || this.guardAccount.joinedRooms.size > 0)
    ) {
      void this.kickGuardTargets(
        this.guardAccount.activeRoom || Array.from(this.guardAccount.joinedRooms)[0] || this.guardRoomId
      );
    }
    this.emitNow();
    return this.getGuardSnapshot();
  }

  public startGuardBanBatch(params: {
    action: 'ban' | 'unban';
    roomId?: string;
    usernames: string[];
    delayMs?: number;
  }): GuardState {
    const acc = this.guardAccount;
    if (!acc || !acc.token) {
      throw new Error('Login Guard terlebih dahulu.');
    }
    if (acc.phase !== 'ready') {
      throw new Error(`Socket Guard belum ready (status: ${acc.phase}).`);
    }

    const action: 'ban' | 'unban' = params.action === 'unban' ? 'unban' : 'ban';
    const requestedParamRoom = (params.roomId || '').trim();
    const roomId = (
      acc.activeRoom ||
      Array.from(acc.joinedRooms)[0] ||
      requestedParamRoom ||
      this.guardRoomId ||
      ''
    ).trim();
    if (!roomId) {
      throw new Error('Nama Channel Guard wajib diisi.');
    }
    // Preserve the user-entered Channel Guard label; never overwrite it with a numeric activeRoom ID
    if (
      requestedParamRoom &&
      (!/^\d+$/.test(requestedParamRoom) || !this.guardRoomId || /^\d+$/.test(this.guardRoomId))
    ) {
      this.guardRoomId = requestedParamRoom;
    } else if (!this.guardRoomId) {
      this.guardRoomId = roomId;
    }

    const guardSelfLower = acc.username.trim().toLowerCase();
    const seen = new Set<string>();
    const cleanUsernames: string[] = [];
    for (const raw of Array.isArray(params.usernames) ? params.usernames : []) {
      const clean = String(raw ?? '').trim();
      const lower = clean.toLowerCase();
      if (!clean || lower === guardSelfLower || seen.has(lower)) continue;
      seen.add(lower);
      cleanUsernames.push(clean);
    }
    if (cleanUsernames.length === 0) {
      throw new Error('Daftar username generate kosong.');
    }

    const delayMs =
      typeof params.delayMs === 'number' && Number.isFinite(params.delayMs)
        ? Math.max(0, Math.min(30_000, Math.floor(params.delayMs)))
        : 2;

    this.guardBanRunId += 1;
    const runId = this.guardBanRunId;
    this.guardBanCancel = false;

    const cmdLabel = `/${action}`;
    this.guardBanRun = {
      running: true,
      action,
      roomId,
      totalCount: cleanUsernames.length,
      sentCount: 0,
      failedCount: 0,
      currentTarget: null,
      statusText: `Menjalankan ${cmdLabel} untuk ${cleanUsernames.length} username di "${roomId}"...`,
    };
    this.emitNow();

    void (async () => {
      try {
        if (!this.isAccountInRoom(acc, roomId)) {
          acc.joinGeneration += 1;
          const gen = acc.joinGeneration;
          acc.leftCooldownUntilByRoom.delete(roomId.toLowerCase());
          acc.desiredRooms.add(roomId);
          await this.sendJoinAttemptWait(acc, roomId, gen, 3500);
        }

        for (let i = 0; i < cleanUsernames.length; i++) {
          if (
            this.destroyed ||
            this.guardBanCancel ||
            this.guardBanRunId !== runId ||
            this.guardAccount !== acc ||
            acc.phase !== 'ready'
          ) {
            break;
          }

          const target = cleanUsernames[i];
          const text = `${cmdLabel} ${target}`;
          this.guardBanRun.currentTarget = target;
          try {
            if (!acc.udpSocket || !acc.udpSessionId || !acc.sessionKey) {
              throw new Error('Socket UDP Guard belum aktif.');
            }
            const encoded = encodeSlashCommandProtobuf({
              roomId,
              command: action,
              args: target,
            });
            this.sendAuthenticatedFrame({
              acc,
              opcode: MIGPY_OPCODES.OP_SLASH_COMMAND,
              bodyFieldNumber: 20,
              bodyBytes: encoded,
              reliable: true,
              roomId,
              frameType: cmdLabel,
              logPayload: { roomId, command: action, args: target, role: 'guard' },
            });
            acc.messagesSent += 1;
            this.guardBanRun.sentCount += 1;
            this.addRoomEvent({
              roomId,
              action: 'message',
              username: acc.username,
              text,
              receivedBy: acc.username,
            });
          } catch {
            this.guardBanRun.failedCount += 1;
          }

          this.guardBanRun.statusText = `${cmdLabel} ${target} (${this.guardBanRun.sentCount}/${cleanUsernames.length})`;
          this.scheduleFastEmit(16);

          if (delayMs > 0 && i < cleanUsernames.length - 1) {
            await waitPreciseMs(
              delayMs,
              () =>
                this.destroyed ||
                this.guardBanCancel ||
                this.guardBanRunId !== runId ||
                this.guardAccount !== acc ||
                acc.phase !== 'ready'
            );
          }
        }
      } finally {
        if (this.guardBanRunId === runId && !this.destroyed) {
          const stopped = this.guardBanCancel;
          this.guardBanRun.running = false;
          this.guardBanRun.currentTarget = null;
          this.guardBanRun.statusText = stopped
            ? `${cmdLabel} dihentikan (${this.guardBanRun.sentCount}/${cleanUsernames.length} terkirim).`
            : `${cmdLabel} selesai: ${this.guardBanRun.sentCount}/${cleanUsernames.length} terkirim${
                this.guardBanRun.failedCount > 0 ? `, ${this.guardBanRun.failedCount} gagal` : ''
              }.`;
          this.emitNow();
        }
      }
    })();

    return this.getGuardSnapshot();
  }

  public stopGuardBanBatch(): GuardState {
    this.guardBanCancel = true;
    this.guardBanRunId += 1;
    if (this.guardBanRun.running) {
      const cmdLabel = this.guardBanRun.action ? `/${this.guardBanRun.action}` : 'Proses';
      this.guardBanRun = {
        ...this.guardBanRun,
        running: false,
        currentTarget: null,
        statusText: `${cmdLabel} dihentikan (${this.guardBanRun.sentCount}/${this.guardBanRun.totalCount} terkirim).`,
      };
      this.emitNow();
    }
    return this.getGuardSnapshot();
  }

  private resetDuelState(opts: { clearAllRooms: boolean; roomIdLower?: string }): void {
    this.voteKickRunId += 1;
    this.cancelVoteKick = true;
    for (const acc of this.accounts.values()) {
      this.clearPendingKickRetry(acc);
    }
    this.voteKickRunServerError = null;
    this.voteKickRun = {
      running: false,
      sent: 0,
      succeeded: 0,
      failed: 0,
      currentLoop: 0,
      totalLoops: 0,
      startedAt: null,
      lastResult: null,
    };
    this.duelVerifyEpoch += 1;
    if (this.duelPostRunVerifyTimer) {
      clearTimeout(this.duelPostRunVerifyTimer);
      this.duelPostRunVerifyTimer = null;
    }
    this.voteKickConfig.targets = [];
    this.kickedTargets.clear();
    this.kickAttemptedByRoom.clear();
    this.targetAbsentSocketsByRoom.clear();
    this.clearAutoSuicideRetryTimers();
    this.activeEnemyVoteOnSquad.clear();
    this.lastAutoSuicideAtByRoomTarget.clear();
    this.autoSuicidedTargetsByRoom.clear();
    this.suicideVotedSocketsByRoomTarget.clear();
    this.resetVoteTimerState(false);

    if (opts.clearAllRooms) {
      this.rooms.clear();
    } else {
      const stillJoinedLower = new Set<string>();
      for (const acc of this.accounts.values()) {
        for (const r of acc.joinedRooms) {
          stillJoinedLower.add(r.toLowerCase());
        }
      }
      for (const key of Array.from(this.rooms.keys())) {
        const lower = key.toLowerCase();
        if (lower === opts.roomIdLower || !stillJoinedLower.has(lower)) {
          this.rooms.delete(key);
        }
      }
    }
  }

  /**
   * Bank & Flat Credit Operations (REST POST /v1/login, /v1/transfer/pin, /v1/transfer)
   */
  private scheduleBankTokenRefresh(expiresInSec: number): void {
    if (this.bankRefreshTimer) {
      clearTimeout(this.bankRefreshTimer);
      this.bankRefreshTimer = null;
    }
    if (!this.bankRefreshToken) return;
    const delayMs = Math.max(15_000, Math.round(expiresInSec * 0.75 * 1000));
    this.bankRefreshTimer = setTimeout(() => {
      this.bankRefreshTimer = null;
      void this.refreshBankToken().catch(() => {});
    }, delayMs);
  }

  private async refreshBankToken(): Promise<boolean> {
    if (!this.bankRefreshToken) return false;
    const candidates = [`${this.config.restBaseUrl}/v1/refresh`, `${this.config.restBaseUrl}/v1/auth/refresh`];
    for (const url of candidates) {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 12_000);
      try {
        const res = await fetch(url, {
          method: 'POST',
          headers: buildRestAuthHeaders({
            token: this.bankToken,
            tokenType: this.bankTokenType,
            cookies: this.bankCookies,
            loginHeaders: this.bankHeaders,
            hasJsonBody: true,
          }),
          body: JSON.stringify({ refreshToken: this.bankRefreshToken }),
          signal: controller.signal,
        });
        const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
        const data = (body.data && typeof body.data === 'object' ? body.data : {}) as Record<string, unknown>;
        if (res.ok) {
          this.bankCookies = mergeSetCookies(this.bankCookies, res.headers);
          const newSessionHeaders = extractSessionLoginHeaders(res.headers, data);
          if (Object.keys(newSessionHeaders).length > 0) {
            this.bankHeaders = mergeHeadersCaseInsensitive(this.bankHeaders, newSessionHeaders);
          }
        }
        const refreshedToken =
          typeof data.token === 'string' && data.token
            ? data.token
            : typeof data.accessToken === 'string' && data.accessToken
              ? data.accessToken
              : typeof data.access_token === 'string' && data.access_token
                ? data.access_token
                : typeof body.token === 'string' && body.token
                  ? body.token
                  : '';
        if (res.ok && refreshedToken) {
          this.bankToken = refreshedToken;
          if (typeof data.tokenType === 'string' && data.tokenType.trim()) {
            this.bankTokenType = data.tokenType.trim();
          }
          if (typeof data.refreshToken === 'string') this.bankRefreshToken = data.refreshToken;
          const expiresInSec =
            typeof data.expiresIn === 'number' && Number.isFinite(data.expiresIn) ? data.expiresIn : 300;
          this.scheduleBankTokenRefresh(expiresInSec);
          return true;
        }
        if (res.status !== 404) break;
      } catch {
        // try next
      } finally {
        clearTimeout(timeout);
      }
    }
    return false;
  }

  public async loginBank(usernameRaw: string, password: string): Promise<BankAccountState> {
    const username = usernameRaw.trim();
    if (!username || !password) throw new Error('Username dan Password Bank wajib diisi.');
    this.addLog({
      direction: 'rest',
      accountId: 'bank',
      username,
      channel: 'REST',
      frameType: 'POST /v1/login (Bank)',
      payload: {
        url: `${this.config.restBaseUrl}/v1/login`,
        username,
        password: '[REDACTED]',
        invisible: false,
      },
    });
    try {
      const res = await this.restLoginCall(username, password, false);
      this.bankToken = res.token;
      this.bankTokenType = res.tokenType;
      this.bankRefreshToken = res.refreshToken;
      this.bankCookies = res.cookies;
      this.bankHeaders = res.headers;
      this.bankPassword = password;
      this.bankState = {
        loggedIn: true,
        username: res.confirmedUser,
        balance: res.balance,
        lastError: null,
      };
      this.scheduleBankTokenRefresh(res.expiresIn);
      this.flatRun.statusText = `Bank "${res.confirmedUser}" login. Saldo: ${res.balance}.`;
      this.addLog({
        direction: 'recv',
        accountId: 'bank',
        username: res.confirmedUser,
        channel: 'REST',
        frameType: 'Bank login success',
        payload: {
          username: res.confirmedUser,
          balance: res.balance,
          tokenType: this.bankTokenType,
          cookieCount: Object.keys(this.bankCookies).length,
          loginHeaderKeys: Object.keys(this.bankHeaders),
          token: '[REDACTED]',
        },
      });
      this.emitNow();
      return { ...this.bankState };
    } catch (err) {
      this.bankToken = null;
      this.bankTokenType = 'Bearer';
      this.bankRefreshToken = null;
      this.bankCookies = {};
      this.bankHeaders = {};
      this.bankPassword = null;
      if (this.bankRefreshTimer) {
        clearTimeout(this.bankRefreshTimer);
        this.bankRefreshTimer = null;
      }
      this.bankState = {
        loggedIn: false,
        username,
        balance: 0,
        lastError: (err as Error).message,
      };
      this.flatRun.statusText = `Gagal login bank: ${(err as Error).message}`;
      this.emitNow();
      throw err;
    }
  }

  public logoutBank(): BankAccountState {
    this.bankToken = null;
    this.bankTokenType = 'Bearer';
    this.bankRefreshToken = null;
    this.bankCookies = {};
    this.bankHeaders = {};
    this.bankPassword = null;
    if (this.bankRefreshTimer) {
      clearTimeout(this.bankRefreshTimer);
      this.bankRefreshTimer = null;
    }
    this.bankState = {
      loggedIn: false,
      username: '',
      balance: 0,
      lastError: null,
    };
    this.flatRun = {
      running: false,
      statusText: 'Bank belum login.',
      totalCount: 0,
      processedCount: 0,
      sentCount: 0,
      successCount: 0,
      failCount: 0,
      rows: [],
    };
    this.emitNow();
    return { ...this.bankState };
  }

  private extractExplicitBalance(obj: Record<string, unknown>): number | undefined {
    const nestedWallet = obj.wallet && typeof obj.wallet === 'object' ? (obj.wallet as Record<string, unknown>) : null;
    const candidates = [
      obj.balanceAfter,
      obj.newBalance,
      obj.senderBalance,
      obj.credit,
      obj.credits,
      obj.balance,
      nestedWallet?.balance,
      nestedWallet?.credit,
    ];
    for (const raw of candidates) {
      if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
      if (typeof raw === 'string' && raw.trim() !== '') {
        const parsed = Number.parseFloat(raw);
        if (Number.isFinite(parsed)) return parsed;
      }
    }
    return undefined;
  }

  private async restTransferCredit(params: {
    senderToken: string;
    tokenType?: string;
    loginCookies?: Record<string, string>;
    loginHeaders?: Record<string, string>;
    accountId?: string;
    toUsername: string;
    amount: number;
    pin: string;
    senderLabel: string;
    isBank?: boolean;
  }): Promise<{ ok: boolean; balanceAfter?: number; error?: string }> {
    const url = `${this.config.restBaseUrl}/v1/transfer`;
    const attemptTransfer = async (
      auth: {
        token: string;
        tokenType?: string;
        cookies?: Record<string, string>;
        loginHeaders?: Record<string, string>;
      },
      tokenUsernameOverride?: string
    ): Promise<{
      httpStatus: number;
      resOk: boolean;
      body: Record<string, unknown>;
    }> => {
      const headers = buildRestAuthHeaders({
        token: auth.token,
        tokenType: auth.tokenType,
        cookies: auth.cookies,
        loginHeaders: auth.loginHeaders,
        hasJsonBody: true,
      });
      const jwtSubject = extractJwtSubject(auth.token);
      const tokenUsername =
        tokenUsernameOverride ??
        jwtSubject ??
        params.senderLabel.trim();
      const tokenUsernameSource = tokenUsernameOverride
        ? 'fallback'
        : jwtSubject
          ? 'jwt'
          : 'senderLabel';
      this.addLog({
        direction: 'rest',
        accountId: params.isBank ? 'bank' : params.accountId ?? 'transfer',
        username: params.senderLabel,
        channel: 'REST',
        frameType: 'POST /v1/transfer',
        payload: {
          url,
          to: params.toUsername,
          amount: params.amount,
          tokenUsername,
          tokenUsernameSource,
          authScheme: headers.Authorization ? headers.Authorization.split(' ')[0] : null,
          hasAuthorization: Boolean(headers.Authorization),
          hasCookie: Boolean(headers.Cookie),
          headerKeys: Object.keys(headers),
          loginHeaderKeys: Object.keys(auth.loginHeaders ?? {}),
        },
      });
      const securityToken = computeTransferSecurityToken(tokenUsername, auth.token);
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 15_000);
      let res: Response;
      try {
        res = await fetch(url, {
          method: 'POST',
          headers,
          body: JSON.stringify({
            toUsername: params.toUsername,
            amount: params.amount,
            token: securityToken,
            pin: params.pin,
          }),
          signal: controller.signal,
        });
      } catch (err) {
        if (err instanceof Error && err.name === 'AbortError') {
          throw new Error('Timeout koneksi REST API saat transfer.');
        }
        throw err;
      } finally {
        clearTimeout(timeout);
      }
      let body: Record<string, unknown> = {};
      try {
        body = (await res.json()) as Record<string, unknown>;
      } catch {
        body = {};
      }
      if (res.ok) {
        const dataForHeaders = (
          body.data && typeof body.data === 'object' ? body.data : body
        ) as Record<string, unknown>;
        const newSessionHeaders = extractSessionLoginHeaders(res.headers, dataForHeaders);
        if (params.isBank) {
          this.bankCookies = mergeSetCookies(this.bankCookies, res.headers);
          if (Object.keys(newSessionHeaders).length > 0) {
            this.bankHeaders = mergeHeadersCaseInsensitive(this.bankHeaders, newSessionHeaders);
          }
        } else if (params.accountId) {
          const acc = this.accounts.get(params.accountId);
          if (acc) {
            acc.loginCookies = mergeSetCookies(acc.loginCookies, res.headers);
            if (Object.keys(newSessionHeaders).length > 0) {
              acc.loginHeaders = mergeHeadersCaseInsensitive(acc.loginHeaders, newSessionHeaders);
            }
          }
        }
      }
      return { httpStatus: res.status, resOk: res.ok, body };
    };

    try {
      let currentAuth = {
        token: params.senderToken,
        tokenType: params.tokenType,
        cookies: params.loginCookies,
        loginHeaders: params.loginHeaders,
      };
      let resp = await attemptTransfer(currentAuth);

      const extractRespText = (r: { body: Record<string, unknown> }) => {
        const dObj = (r.body.data && typeof r.body.data === 'object' ? r.body.data : {}) as Record<string, unknown>;
        return [r.body.error, dObj.error, r.body.message, dObj.message]
          .filter((v): v is string => typeof v === 'string')
          .join(' ');
      };

      const isTransferTokenInvalid = (r: { httpStatus: number; body: Record<string, unknown> }) => {
        if (r.httpStatus !== 400 && r.httpStatus !== 403) return false;
        return /TRANSFER_TOKEN_INVALID|invalid\s+(?:transfer|security)\s+token/i.test(extractRespText(r));
      };

      const firstRespText = extractRespText(resp);
      const isLockoutOrBadPin = this.isFatalTransferAttemptError(firstRespText);

      if (
        (resp.httpStatus === 401 || resp.httpStatus === 403) &&
        !isLockoutOrBadPin &&
        !isTransferTokenInvalid(resp)
      ) {
        if (params.isBank) {
          let renewed = (await this.refreshBankToken()) && Boolean(this.bankToken);
          if (!renewed && this.bankState.username && this.bankPassword) {
            try {
              await this.loginBank(this.bankState.username, this.bankPassword);
              renewed = Boolean(this.bankToken);
            } catch {
              renewed = false;
            }
          }
          if (renewed && this.bankToken) {
            currentAuth = {
              token: this.bankToken,
              tokenType: this.bankTokenType,
              cookies: this.bankCookies,
              loginHeaders: this.bankHeaders,
            };
            resp = await attemptTransfer(currentAuth);
          }
        } else if (params.accountId) {
          const acc = this.accounts.get(params.accountId);
          if (acc) {
            let renewed = false;
            try {
              await this.refreshAccountToken(acc.id);
              renewed = Boolean(acc.token);
            } catch {
              renewed = false;
            }
            if (!renewed && acc.username && acc.password) {
              try {
                const loginRes = await this.restLoginCall(acc.username, acc.password, acc.invisible);
                acc.token = loginRes.token;
                acc.tokenType = loginRes.tokenType;
                acc.refreshToken = loginRes.refreshToken;
                acc.tokenExpiresAtMs = Date.now() + loginRes.expiresIn * 1000;
                acc.loginCookies = loginRes.cookies;
                acc.loginHeaders = loginRes.headers;
                renewed = true;
              } catch {
                renewed = false;
              }
            }
            if (renewed && acc.token) {
              currentAuth = {
                token: acc.token,
                tokenType: acc.tokenType,
                cookies: acc.loginCookies,
                loginHeaders: acc.loginHeaders,
              };
              resp = await attemptTransfer(currentAuth);
            }
          }
        }
      }

      if (resp.httpStatus === 429 && !this.isFatalTransferAttemptError(extractRespText(resp))) {
        await sleep(650);
        resp = await attemptTransfer(currentAuth);
      }

      if (isTransferTokenInvalid(resp)) {
        const senderAcc = params.accountId ? this.accounts.get(params.accountId) : undefined;
        const primaryUser = extractJwtSubject(currentAuth.token) ?? params.senderLabel.trim();
        const fallbackUsers = [
          params.senderLabel.trim(),
          params.senderLabel.trim().toLowerCase(),
          senderAcc?.userId?.trim() || '',
        ].filter((u, idx, arr) => u.length > 0 && u !== primaryUser && arr.indexOf(u) === idx);
        for (const fallbackUser of fallbackUsers) {
          resp = await attemptTransfer(currentAuth, fallbackUser);
          if (!isTransferTokenInvalid(resp)) {
            break;
          }
        }
      }

      const dataObj = (
        resp.body.data && typeof resp.body.data === 'object' ? resp.body.data : {}
      ) as Record<string, unknown>;

      if (
        resp.resOk &&
        !resp.body.error &&
        !dataObj.error &&
        resp.body.ok !== false &&
        resp.body.success !== false &&
        dataObj.ok !== false &&
        dataObj.success !== false &&
        resp.body.status !== 'error' &&
        resp.body.status !== 'fail' &&
        dataObj.status !== 'error' &&
        dataObj.status !== 'fail'
      ) {
        const balanceAfter =
          this.extractExplicitBalance(dataObj) ?? this.extractExplicitBalance(resp.body);
        this.addLog({
          direction: 'recv',
          accountId: params.isBank ? 'bank' : params.accountId ?? 'transfer',
          username: params.senderLabel,
          channel: 'REST',
          frameType: 'POST /v1/transfer -> success',
          payload: { to: params.toUsername, amount: params.amount, balanceAfter: balanceAfter ?? null },
        });
        return { ok: true, balanceAfter };
      }

      const serverMsg =
        typeof dataObj.message === 'string' && dataObj.message.trim()
          ? dataObj.message.trim()
          : typeof resp.body.message === 'string' && resp.body.message.trim()
            ? resp.body.message.trim()
            : typeof dataObj.error === 'string' && dataObj.error.trim()
              ? dataObj.error.trim()
              : typeof resp.body.error === 'string' && resp.body.error.trim()
                ? resp.body.error.trim()
                : `Transfer gagal (HTTP ${resp.httpStatus})`;
      const msg =
        resp.httpStatus === 404
          ? `${serverMsg} (Endpoint POST /v1/transfer belum aktif/tersedia di ${this.config.restBaseUrl})`
          : serverMsg;
      this.addLog({
        direction: 'recv',
        accountId: params.isBank ? 'bank' : params.accountId ?? 'transfer',
        username: params.senderLabel,
        channel: 'REST',
        frameType: `POST /v1/transfer -> HTTP ${resp.httpStatus}`,
        payload: {
          url,
          httpStatus: resp.httpStatus,
          to: params.toUsername,
          amount: params.amount,
          errorCode: resp.body.error ?? null,
          error: serverMsg,
        },
      });
      return { ok: false, error: msg };
    } catch (err) {
      const msg = (err as Error).message;
      this.addLog({
        direction: 'system',
        accountId: params.isBank ? 'bank' : params.accountId ?? 'transfer',
        username: params.senderLabel,
        channel: 'REST',
        frameType: 'POST /v1/transfer -> network error',
        payload: { to: params.toUsername, amount: params.amount, error: msg },
      });
      return { ok: false, error: msg };
    }
  }

  public async setTransferPin(params: {
    target: 'bank' | string;
    password: string;
    newPin: string;
  }): Promise<void> {
    const isBank = params.target === 'bank';
    const acc = isBank ? undefined : this.accounts.get(params.target);
    let token = isBank ? this.bankToken : acc?.token ?? null;
    if (!token) throw new Error('Akun belum login.');

    const doRequest = async (tok: string) => {
      const headers = buildRestAuthHeaders({
        token: tok,
        tokenType: isBank ? this.bankTokenType : acc?.tokenType,
        cookies: isBank ? this.bankCookies : acc?.loginCookies,
        loginHeaders: isBank ? this.bankHeaders : acc?.loginHeaders,
        hasJsonBody: true,
      });
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 12_000);
      try {
        const res = await fetch(`${this.config.restBaseUrl}/v1/transfer/pin`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ password: params.password, newPin: params.newPin }),
          signal: controller.signal,
        });
        const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
        return { res, body };
      } catch (err) {
        if (err instanceof Error && err.name === 'AbortError') {
          throw new Error('Timeout koneksi REST API saat update PIN.');
        }
        throw err;
      } finally {
        clearTimeout(timeout);
      }
    };

    let { res, body } = await doRequest(token);
    const extractPinRespText = (b: Record<string, unknown>) => {
      const d = (b.data && typeof b.data === 'object' ? b.data : {}) as Record<string, unknown>;
      return [b.error, d.error, b.message, d.message]
        .filter((v): v is string => typeof v === 'string')
        .join(' ');
    };
    const firstPinText = extractPinRespText(body);
    const isPinOrPasswordFailure =
      this.isFatalTransferAttemptError(firstPinText) ||
      (/password/i.test(firstPinText) && /(invalid|wrong|salah|incorrect)/i.test(firstPinText));

    if ((res.status === 401 || res.status === 403) && !isPinOrPasswordFailure) {
      if (isBank) {
        const renewed = (await this.refreshBankToken()) && Boolean(this.bankToken);
        if (renewed && this.bankToken) {
          token = this.bankToken;
          ({ res, body } = await doRequest(token));
        }
      } else if (acc) {
        try {
          await this.refreshAccountToken(acc.id);
          if (acc.token) {
            token = acc.token;
            ({ res, body } = await doRequest(token));
          }
        } catch {
          // keep original response
        }
      }
    } else if (res.status === 429 && !isPinOrPasswordFailure) {
      await sleep(600);
      ({ res, body } = await doRequest(token));
    }

    const dataObj = (body.data && typeof body.data === 'object' ? body.data : {}) as Record<string, unknown>;
    if (!res.ok || body.ok === false || body.success === false || body.error || dataObj.error) {
      const msg =
        typeof dataObj.message === 'string' && dataObj.message.trim()
          ? dataObj.message.trim()
          : typeof body.message === 'string' && body.message.trim()
            ? body.message.trim()
            : typeof dataObj.error === 'string' && dataObj.error.trim()
              ? dataObj.error.trim()
              : typeof body.error === 'string' && body.error.trim()
                ? body.error.trim()
                : `Gagal set PIN transfer (HTTP ${res.status}).`;
      throw new Error(msg);
    }
  }

  public async setTransferPinAllMulti(params: {
    password?: string;
    newPin: string;
  }): Promise<{
    total: number;
    succeeded: number;
    failed: Array<{ username: string; error: string }>;
  }> {
    const newPin = params.newPin.trim();
    if (!newPin) throw new Error('Masukkan PIN baru.');

    const loggedInAccounts = Array.from(this.accounts.values()).filter((acc) => Boolean(acc.token));
    if (loggedInAccounts.length === 0) {
      throw new Error('Belum ada akun multi yang login.');
    }

    const overridePassword = typeof params.password === 'string' ? params.password : '';
    let succeeded = 0;
    const failed: Array<{ username: string; error: string }> = [];
    for (let idx = 0; idx < loggedInAccounts.length; idx++) {
      const acc = loggedInAccounts[idx];
      try {
        const effectivePassword = overridePassword.length > 0 ? overridePassword : acc.password;
        if (!effectivePassword) {
          throw new Error('Password akun tidak tersedia.');
        }
        await this.setTransferPin({
          target: acc.id,
          password: effectivePassword,
          newPin,
        });
        succeeded += 1;
      } catch (err) {
        const errMsg = (err as Error)?.message || 'Gagal set PIN transfer.';
        failed.push({
          username: acc.username || `akun-${idx + 1}`,
          error: errMsg,
        });
        if (this.isFatalTransferAttemptError(errMsg) || (overridePassword.length > 0 && /password/i.test(errMsg))) {
          break;
        }
      }
      if (idx < loggedInAccounts.length - 1) {
        await sleep(80);
      }
    }

    this.addLog({
      direction: 'system',
      accountId: 'transfer',
      username: 'ALL_MULTI',
      channel: 'REST',
      frameType: 'BATCH_SET_TRANSFER_PIN',
      payload: {
        total: loggedInAccounts.length,
        succeeded,
        failedCount: failed.length,
      },
    });

    return {
      total: loggedInAccounts.length,
      succeeded,
      failed,
    };
  }

  public async runFlatTransfer(params: {
    pin: string;
    targetAmount: number;
    slotUsernames: Array<{ slotIndex: number; username: string }>;
    bankUsername?: string;
    bankPassword?: string;
  }): Promise<FlatRunState> {
    if (this.flatRun.running) {
      throw new Error('Proses FLAT / Even Out masih berjalan.');
    }
    const reqBankUser = params.bankUsername?.trim() || '';
    const reqBankPass = params.bankPassword || '';

    if (
      reqBankUser &&
      reqBankPass &&
      (!this.bankState.loggedIn ||
        !this.bankToken ||
        this.bankState.username.toLowerCase() !== reqBankUser.toLowerCase())
    ) {
      await this.loginBank(reqBankUser, reqBankPass);
    } else if ((!this.bankState.loggedIn || !this.bankToken) && reqBankUser) {
      const matchedAcc = Array.from(this.accounts.values()).find(
        (a) => a.username.toLowerCase() === reqBankUser.toLowerCase() && Boolean(a.token)
      );
      if (matchedAcc?.token) {
        this.bankToken = matchedAcc.token;
        this.bankTokenType = matchedAcc.tokenType;
        this.bankRefreshToken = matchedAcc.refreshToken;
        this.bankCookies = { ...matchedAcc.loginCookies };
        this.bankHeaders = { ...matchedAcc.loginHeaders };
        this.bankPassword = matchedAcc.password || null;
        this.bankState = {
          loggedIn: true,
          username: matchedAcc.username,
          balance: matchedAcc.balance,
          lastError: null,
        };
      }
    }

    if (!this.bankState.loggedIn || !this.bankToken) {
      throw new Error('Login akun Bank terlebih dahulu.');
    }
    const pin = params.pin.trim();
    if (!pin) throw new Error('Masukkan PIN transfer Bank.');
    const targetAmount = Math.max(1, Math.floor(params.targetAmount));

    const seenLower = new Set<string>();
    const validSlots = params.slotUsernames.filter((s) => {
      const clean = s.username.trim();
      const lower = clean.toLowerCase();
      if (!clean || seenLower.has(lower)) return false;
      seenLower.add(lower);
      return true;
    });
    if (validSlots.length === 0) {
      throw new Error('Tidak ada username troop yang terisi.');
    }

    const bankUserLower = this.bankState.username.trim().toLowerCase();
    const rows: FlatTransferRow[] = validSlots.map((s) => {
      const clean = s.username.trim();
      const acc = Array.from(this.accounts.values()).find(
        (a) => a.username.toLowerCase() === clean.toLowerCase()
      );
      return {
        slotIndex: s.slotIndex,
        username: clean,
        startBalance: acc?.balance ?? 0,
        targetBalance: targetAmount,
        status: 'pending',
      };
    });

    this.flatRun = {
      running: true,
      statusText: `Menjalankan FLAT ke ${rows.length} akun troop (target ${targetAmount})...`,
      totalCount: rows.length,
      processedCount: 0,
      sentCount: 0,
      successCount: 0,
      failCount: 0,
      rows,
    };
    this.emitNow();

    try {
      for (let i = 0; i < rows.length; i++) {
        const row = rows[i];
        if (row.username.toLowerCase() === bankUserLower) {
          row.status = 'skipped';
          row.message = 'Akun Bank';
          this.flatRun.processedCount += 1;
          this.flatRun.successCount += 1;
          this.emitNow();
          continue;
        }
        const delta = targetAmount - row.startBalance;
        if (delta <= 0) {
          row.status = 'skipped';
          row.message = `Sudah >= ${targetAmount}`;
          this.flatRun.processedCount += 1;
          this.flatRun.successCount += 1;
          this.emitNow();
          continue;
        }

        this.flatRun.sentCount += 1;
        const result = await this.restTransferCredit({
          senderToken: this.bankToken!,
          tokenType: this.bankTokenType,
          loginCookies: this.bankCookies,
          loginHeaders: this.bankHeaders,
          toUsername: row.username,
          amount: delta,
          pin,
          senderLabel: this.bankState.username,
          isBank: true,
        });

        this.flatRun.processedCount += 1;
        if (result.ok) {
          row.status = 'success';
          row.message = `+${delta} CR`;
          if (result.balanceAfter !== undefined) {
            this.bankState.balance = result.balanceAfter;
          } else {
            this.bankState.balance = Math.max(0, this.bankState.balance - delta);
          }
          const troopAcc = Array.from(this.accounts.values()).find(
            (a) => a.username.toLowerCase() === row.username.toLowerCase()
          );
          if (troopAcc) troopAcc.balance = targetAmount;
          this.flatRun.successCount += 1;
        } else {
          const errMsg = result.error || 'Transfer gagal';
          row.status = 'error';
          row.message = errMsg;
          this.flatRun.failCount += 1;
          if (this.isFatalTransferAttemptError(errMsg)) {
            this.emitNow();
            break;
          }
        }
        this.emitNow();
        if (i < rows.length - 1) {
          await sleep(120);
        }
      }

      const firstErr = rows.find((r) => r.status === 'error')?.message;
      this.flatRun.statusText =
        this.flatRun.failCount > 0 && firstErr
          ? `FLAT selesai: ${this.flatRun.successCount} berhasil, ${this.flatRun.failCount} gagal (${firstErr}).`
          : `FLAT selesai: ${this.flatRun.successCount} berhasil, ${this.flatRun.failCount} gagal.`;
      this.flatRun.running = false;
      return { ...this.flatRun };
    } finally {
      this.flatRun.running = false;
      this.emitNow();
    }
  }

  private isFatalTransferAttemptError(msg: string): boolean {
    if (!msg) return false;
    if (/too many failed|failed attempts|try again later|locked|lockout/i.test(msg)) {
      return true;
    }
    return /pin/i.test(msg) && /(invalid|wrong|salah|incorrect|mismatch|required)/i.test(msg);
  }

  public async runEvenOutBalanceTroop(params: { pin: string }): Promise<FlatRunState> {
    if (this.flatRun.running) {
      throw new Error('Proses FLAT / Even Out masih berjalan.');
    }
    const pin = params.pin.trim();
    if (!pin) throw new Error('Masukkan PIN TROOP terlebih dahulu.');
    const loggedTroops = Array.from(this.accounts.values()).filter((a) => Boolean(a.token));
    if (loggedTroops.length < 2) {
      throw new Error('Minimal 2 akun troop harus login untuk meratakan saldo.');
    }

    const total = loggedTroops.reduce((sum, a) => sum + Math.floor(a.balance), 0);
    const avg = Math.floor(total / loggedTroops.length);
    const rows: FlatTransferRow[] = loggedTroops.map((a, idx) => ({
      slotIndex: a.slotIndex ?? idx + 1,
      username: a.username,
      startBalance: a.balance,
      targetBalance: avg,
      status: 'pending',
    }));

    this.flatRun = {
      running: true,
      statusText: `Meratakan saldo ${loggedTroops.length} troop ke target ${avg}...`,
      totalCount: rows.length,
      processedCount: 0,
      sentCount: 0,
      successCount: 0,
      failCount: 0,
      rows,
    };
    this.emitNow();

    try {
      const donors = loggedTroops
        .filter((a) => a.balance > avg)
        .map((a) => ({ acc: a, excess: Math.floor(a.balance - avg) }));
      const receivers = loggedTroops
        .filter((a) => a.balance < avg)
        .map((a) => ({ acc: a, need: Math.floor(avg - a.balance) }));

      const updateProcessed = () => {
        this.flatRun.processedCount = rows.filter((r) => r.status !== 'pending').length;
      };

      for (const recv of receivers) {
        const rRow = rows.find((r) => r.username === recv.acc.username);
        let receivedSum = 0;
        while (recv.need > 0 && donors.length > 0) {
          const donor = donors[0];
          const sendAmt = Math.min(recv.need, donor.excess);
          if (sendAmt <= 0) {
            donors.shift();
            continue;
          }
          this.flatRun.sentCount += 1;
          const res = await this.restTransferCredit({
            senderToken: donor.acc.token!,
            tokenType: donor.acc.tokenType,
            loginCookies: donor.acc.loginCookies,
            loginHeaders: donor.acc.loginHeaders,
            accountId: donor.acc.id,
            toUsername: recv.acc.username,
            amount: sendAmt,
            pin,
            senderLabel: donor.acc.username,
          });
          if (res.ok) {
            if (res.balanceAfter !== undefined) {
              donor.acc.balance = res.balanceAfter;
              donor.excess = Math.max(0, Math.floor(res.balanceAfter - avg));
            } else {
              donor.acc.balance -= sendAmt;
              donor.excess -= sendAmt;
            }
            recv.acc.balance += sendAmt;
            recv.need -= sendAmt;
            receivedSum += sendAmt;
            this.flatRun.successCount += 1;
            if (rRow) {
              rRow.message = `+${receivedSum} CR`;
              if (recv.need === 0) rRow.status = 'success';
            }
            if (donor.excess <= 0) donors.shift();
          } else {
            this.flatRun.failCount += 1;
            const errMsg = res.error || 'Transfer gagal';
            const dRow = rows.find((r) => r.username === donor.acc.username);
            if (dRow && dRow.status === 'pending') {
              dRow.status = 'error';
              dRow.message = errMsg;
            }
            if (rRow) {
              rRow.status = 'error';
              rRow.message = errMsg;
            }
            donors.shift();
            updateProcessed();
            this.emitNow();
            if (this.isFatalTransferAttemptError(errMsg)) {
              break;
            }
            continue;
          }
          updateProcessed();
          this.emitNow();
          if (recv.need > 0 || donors.length > 0) {
            await sleep(120);
          }
        }
        if (rRow && rRow.status === 'pending' && recv.need === 0) {
          rRow.status = 'success';
          if (!rRow.message) rRow.message = 'Seimbang';
          updateProcessed();
          this.emitNow();
        }
        const firstErrCheck = rows.find((r) => r.status === 'error')?.message;
        if (firstErrCheck && this.isFatalTransferAttemptError(firstErrCheck)) {
          break;
        }
      }

      for (const row of rows) {
        if (row.status === 'pending') {
          row.status = 'success';
          if (!row.message) row.message = 'Seimbang';
        }
      }
      this.flatRun.processedCount = rows.length;
      const firstErr = rows.find((r) => r.status === 'error')?.message;
      this.flatRun.statusText =
        this.flatRun.failCount > 0 && firstErr
          ? `Even Out selesai: ${this.flatRun.successCount} berhasil, ${this.flatRun.failCount} gagal (${firstErr}).`
          : `Even Out selesai (target rata-rata ${avg}).`;
      this.flatRun.running = false;
      return { ...this.flatRun };
    } finally {
      this.flatRun.running = false;
      this.emitNow();
    }
  }

  public logoutAccount(accountId: string, suppressEmit = false): void {
    const acc = this.accounts.get(accountId);
    if (!acc) return;
    acc.manualDisconnect = true;
    acc.autoReconnect = false;

    const roomsToLeave = new Set<string>([
      ...acc.joinedRooms,
      ...acc.desiredRooms,
      ...(acc.activeRoom ? [acc.activeRoom] : []),
      ...(acc.pendingJoin?.roomId ? [acc.pendingJoin.roomId] : []),
    ]);
    for (const roomId of roomsToLeave) {
      try {
        this.leaveRoom(roomId, acc.id, true);
      } catch {
        // ignore
      }
    }

    if (acc.refreshTimer) {
      clearTimeout(acc.refreshTimer);
      acc.refreshTimer = null;
    }
    this.closeUdpSocketOnly(acc);
    acc.token = null;
    acc.tokenType = 'Bearer';
    acc.refreshToken = null;
    acc.tokenExpiresAtMs = null;
    acc.loginCookies = {};
    acc.loginHeaders = {};
    acc.phase = 'disconnected';
    acc.joinedRooms.clear();
    acc.desiredRooms.clear();
    acc.activeRoom = null;
    if (!suppressEmit) {
      this.emitNow();
    }
  }

  public removeAccount(accountId: string): void {
    this.logoutAccount(accountId, true);
    this.accounts.delete(accountId);
    this.emitNow();
  }

  public async disconnectAll(roomIdHint?: string): Promise<void> {
    // Immediately abort any active KickAll loop before leave/logout work
    this.cancelVoteKick = true;
    this.voteKickRunId += 1;
    this.voteKickRun.running = false;
    const fallbackRooms = new Map<string, string>();
    const addFallbackRoom = (r?: string | null) => {
      const clean = r?.trim();
      if (clean && !fallbackRooms.has(clean.toLowerCase())) {
        fallbackRooms.set(clean.toLowerCase(), clean);
      }
    };
    addFallbackRoom(roomIdHint);
    addFallbackRoom(this.voteKickConfig.roomId);
    for (const roomKey of this.rooms.keys()) {
      addFallbackRoom(roomKey);
    }

    const targets = Array.from(this.accounts.values()).sort(
      (a, b) => (a.slotIndex ?? 999) - (b.slotIndex ?? 999) || a.username.localeCompare(b.username)
    );

    const roomListByAcc = new Map<string, string[]>();
    const verifyRoomsMap = new Map<string, string>();
    const expectedGenByAcc = new Map<string, number>();

    for (const acc of targets) {
      acc.manualDisconnect = true;
      acc.autoReconnect = false;
      if (acc.joinDelayTimer) {
        clearTimeout(acc.joinDelayTimer);
        acc.joinDelayTimer = null;
      }
      if (acc.leaveDelayTimer) {
        clearTimeout(acc.leaveDelayTimer);
        acc.leaveDelayTimer = null;
      }
      acc.joinGeneration += 1;
      expectedGenByAcc.set(acc.id, acc.joinGeneration);

      const perAccRooms = new Map<string, string>();
      const pushAccRoom = (r?: string | null) => {
        const clean = r?.trim();
        if (clean && !perAccRooms.has(clean.toLowerCase())) {
          perAccRooms.set(clean.toLowerCase(), clean);
        }
      };
      for (const r of acc.joinedRooms) pushAccRoom(r);
      pushAccRoom(acc.activeRoom);
      pushAccRoom(acc.pendingJoin?.roomId);
      for (const r of acc.desiredRooms) pushAccRoom(r);
      for (const r of acc.joinQueue) pushAccRoom(r);
      for (const r of fallbackRooms.values()) pushAccRoom(r);

      const roomList = Array.from(perAccRooms.values());
      roomListByAcc.set(acc.id, roomList);
      for (const r of roomList) {
        if (!verifyRoomsMap.has(r.toLowerCase())) {
          verifyRoomsMap.set(r.toLowerCase(), r);
        }
      }

      if (acc.pendingJoin) {
        clearTimeout(acc.pendingJoin.timeoutTimer);
        acc.pendingJoin.resolve(false);
        acc.pendingJoin = null;
      }
      acc.joinedRooms.clear();
      acc.desiredRooms.clear();
      acc.joinQueue = [];
      acc.activeRoom = null;
    }

    this.resetDuelState({ clearAllRooms: true });
    this.abortPendingFloodRuns();

    const isReadySocket = (acc: InternalAccount) =>
      acc.phase === 'ready' && Boolean(acc.udpSocket) && Boolean(acc.udpSessionId) && Boolean(acc.sessionKey);

    const sendSingleLeave = (acc: InternalAccount, targetRoom: string) => {
      if (acc.joinGeneration !== expectedGenByAcc.get(acc.id) || !isReadySocket(acc)) {
        return false;
      }
      try {
        const leaveBody = encodeRoomRefBody(targetRoom);
        this.sendAuthenticatedFrame({
          acc,
          opcode: MIGPY_OPCODES.OP_LEAVE,
          bodyFieldNumber: 21,
          bodyBytes: leaveBody,
          reliable: true,
          roomId: targetRoom,
          frameType: 'OP_LEAVE',
          logPayload: { roomId: targetRoom, role: 'logout_all' },
        });
        return true;
      } catch {
        return false;
      }
    };

    const readyTargets = targets.filter(isReadySocket);
    let sentLeave = false;

    for (let i = 0; i < readyTargets.length; i++) {
      const acc = readyTargets[i];
      this.clearPendingKickRetry(acc);
      acc.cachedRoutingToken = null;
      const roomList = roomListByAcc.get(acc.id) ?? [];
      for (const targetRoom of roomList) {
        if (sendSingleLeave(acc, targetRoom)) {
          sentLeave = true;
        }
      }
      if (!this.destroyed && i < readyTargets.length - 1 && roomList.length > 0) {
        await sleep(25);
      }
    }

    // Strictly cap post-leave REST verification so LOGOUT ALL never hangs on slow/429 REST endpoints
    if (sentLeave && !this.destroyed && verifyRoomsMap.size > 0) {
      await sleep(200);
      const verifyDeadlineMs = Date.now() + 2500;
      const verifyRooms = Array.from(verifyRoomsMap.values()).slice(0, 3);
      for (const vRoom of verifyRooms) {
        if (this.destroyed) break;
        const remainingMs = verifyDeadlineMs - Date.now();
        if (remainingMs <= 150) break;
        const presentUsers = await Promise.race([
          this.fetchRoomUsernamesSilent(vRoom),
          sleep(remainingMs).then(() => null),
        ]);
        if (!presentUsers || this.destroyed) continue;
        const stragglers = readyTargets.filter(
          (acc) =>
            acc.joinGeneration === expectedGenByAcc.get(acc.id) &&
            isReadySocket(acc) &&
            presentUsers.has(acc.username.toLowerCase())
        );
        for (let i = 0; i < stragglers.length; i++) {
          sendSingleLeave(stragglers[i], vRoom);
          if (i < stragglers.length - 1 && Date.now() < verifyDeadlineMs) {
            await sleep(40);
          }
        }
      }
    } else if (sentLeave) {
      await sleep(100);
    }

    for (const id of Array.from(this.accounts.keys())) {
      this.logoutAccount(id, true);
    }
    this.accounts.clear();
    this.emitNow();
  }

  public sendRawAppFrame(accountId: string, jsonPayload: Record<string, unknown>): void {
    const acc = this.accounts.get(accountId);
    if (!acc || acc.phase !== 'ready') throw new Error('Socket akun belum siap.');
    const encoded = encodeAppFrameProtobuf(jsonPayload);
    this.sendAuthenticatedFrame({
      acc,
      opcode: MIGPY_OPCODES.OP_APP_FRAME,
      bodyFieldNumber: 20,
      bodyBytes: encoded,
      reliable: true,
      roomId: acc.activeRoom || '',
      frameType: 'OP_APP_FRAME',
      logPayload: jsonPayload,
    });
  }

  public clearLogs(): void {
    this.logs = [];
    this.emitNow();
  }

  public clearRoomEvents(): void {
    this.roomEvents = [];
    this.emitNow();
  }

  public async destroy(): Promise<void> {
    if (this.destroyed) return;
    this.destroyed = true;
    this.cancelVoteKick = true;
    this.voteKickRun.running = false;
    this.duelVerifyEpoch += 1;
    if (this.duelPostRunVerifyTimer) {
      clearTimeout(this.duelPostRunVerifyTimer);
      this.duelPostRunVerifyTimer = null;
    }
    this.clearVoteTimerHandles();
    this.abortPendingFloodRuns();
    this.guardBanCancel = true;
    this.guardBanRunId += 1;
    await this.logoutGuard(true);
    if (this.broadcastTimer) {
      clearTimeout(this.broadcastTimer);
      this.broadcastTimer = null;
    }
    if (this.fastBroadcastTimer) {
      clearTimeout(this.fastBroadcastTimer);
      this.fastBroadcastTimer = null;
    }
    if (this.bankRefreshTimer) {
      clearTimeout(this.bankRefreshTimer);
      this.bankRefreshTimer = null;
    }
    this.listeners.clear();
    await this.disconnectAll();
    this.listeners.clear();
  }
}
