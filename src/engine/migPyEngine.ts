import dgram from 'node:dgram';
import crypto from 'node:crypto';
import type {
  BankAccountState,
  FlatRunState,
  FlatTransferRow,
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
} from '../types.ts';
import {
  MIGPY_OPCODES,
  OPCODE_NAMES,
  buildAuthenticatedEnvelopeV4,
  computeTransferSecurityToken,
  decodeAppEventJson,
  encodeAppFrameProtobuf,
  encodeEnvelopeV4,
  encodeHelloBody,
  encodeHelloProofBody,
  encodeKickCommandBody,
  encodePingBody,
  encodeRoomMessageBody,
  encodeRoomRefBody,
  encodeSlashCommandProtobuf,
  formatOpcodeHex,
  parseProtobufMap,
  parseRoomStateMembers,
  redactLogPayload,
} from './migPyProtocol.ts';

const MAX_LOGS = 150;
const MAX_ROOM_EVENTS = 150;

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
  refreshToken: string | null;
  tokenExpiresAtMs: number | null;
  refreshTimer: ReturnType<typeof setTimeout> | null;
  udpSocket: dgram.Socket | null;
  udpSessionId: bigint | null;
  userId: string;
  sessionKey: Buffer | null;
  clientNonce: Buffer;
  sequence: number;
  authRetryCount: number;
  reconnectAttempt: number;
  autoReconnect: boolean;
  manualDisconnect: boolean;
  authTimer: ReturnType<typeof setTimeout> | null;
  reconnectTimer: ReturnType<typeof setTimeout> | null;
  heartbeatTimer: ReturnType<typeof setInterval> | null;
  watchdogTimer: ReturnType<typeof setInterval> | null;
  lastIncomingAtMs: number | null;
  lastPingSentPerfMs: number | null;
  lastPingSentAt: string | null;
  lastPongAt: string | null;
  latencyMs: number | null;
  joinedRooms: Set<string>;
  desiredRooms: Set<string>;
  activeRoom: string | null;
  joinQueue: string[];
  pendingJoin: PendingJoinRequest | null;
  cooldownUntilByRoom: Map<string, number>;
  balance: number;
  lastError: string | null;
  lastErrorCode: string | null;
  profile: MigPyAccountProfile | null;
  messagesSent: number;
  kicksSent: number;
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

function normalizeRestBaseUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, '').replace(/\/v1$/i, '');
  if (!trimmed) return 'https://api.migpy.com';
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  return `https://${trimmed}`;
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

function orderTargets(list: string[], order: TargetOrder): string[] {
  const arr = [...list];
  if (order === 'ascending') {
    return arr.sort((a, b) => a.localeCompare(b));
  }
  if (order === 'descending') {
    return arr.sort((a, b) => b.localeCompare(a));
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
  private snapshotSeq = 0;
  private listeners = new Set<(snapshot: MigPyEngineSnapshot) => void>();
  private broadcastTimer: ReturnType<typeof setTimeout> | null = null;

  private config: MigPyEndpointConfig = {
    restBaseUrl: normalizeRestBaseUrl(process.env.MIGPY_REST_BASE_URL || 'https://api.migpy.com'),
    udpHost: (process.env.MIGPY_UDP_HOST || 'gateway.migpy.com').trim(),
    udpPort: Math.max(1, Math.min(65535, Number(process.env.MIGPY_UDP_PORT || 9191) || 9191)),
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
  private kickedTargets = new Set<string>();

  private bankToken: string | null = null;
  private bankRefreshToken: string | null = null;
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

  public subscribe(listener: (snapshot: MigPyEngineSnapshot) => void): () => void {
    this.listeners.add(listener);
    listener(this.getSnapshot());
    return () => {
      this.listeners.delete(listener);
    };
  }

  private scheduleEmit(): void {
    if (this.broadcastTimer) return;
    this.broadcastTimer = setTimeout(() => {
      this.broadcastTimer = null;
      const snap = this.getSnapshot();
      for (const listener of this.listeners) {
        try {
          listener(snap);
        } catch {
          // ignore
        }
      }
    }, 35);
  }

  private emitNow(): void {
    if (this.broadcastTimer) {
      clearTimeout(this.broadcastTimer);
      this.broadcastTimer = null;
    }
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
    this.scheduleEmit();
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
    this.scheduleEmit();
  }

  public getSnapshot(): MigPyEngineSnapshot {
    this.snapshotSeq += 1;
    const accountList: MigPyAccountState[] = Array.from(this.accounts.values())
      .sort((a, b) => (a.slotIndex ?? 999) - (b.slotIndex ?? 999) || a.username.localeCompare(b.username))
      .map((a) => {
        const cooldownObj: Record<string, number> = {};
        const now = Date.now();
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
          reconnectAttempt: a.reconnectAttempt,
          authRetryCount: a.authRetryCount,
          autoReconnect: a.autoReconnect,
          cooldownUntilByRoom: cooldownObj,
          profile: a.profile,
          messagesSent: a.messagesSent,
          kicksSent: a.kicksSent,
          connectedAt: a.connectedAt,
        };
      });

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
      serverTimeMs: Date.now(),
      config: { ...this.config },
      accounts: accountList,
      rooms: roomsObj,
      roomEvents: [...this.roomEvents],
      voteKickConfig: {
        ...this.voteKickConfig,
        targets: [...this.voteKickConfig.targets],
        whitelist: [...this.voteKickConfig.whitelist],
      },
      voteKickRun: { ...this.voteKickRun },
      kickedTargets: Array.from(this.kickedTargets),
      bank: { ...this.bankState },
      flatRun: {
        ...this.flatRun,
        rows: this.flatRun.rows.map((r) => ({ ...r })),
      },
      logs: [...this.logs],
    };
  }

  public updateConfig(patch: Partial<MigPyEndpointConfig>): MigPyEndpointConfig {
    if (typeof patch.restBaseUrl === 'string' && patch.restBaseUrl.trim()) {
      this.config.restBaseUrl = normalizeRestBaseUrl(patch.restBaseUrl);
    }
    if (typeof patch.udpHost === 'string' && patch.udpHost.trim()) {
      this.config.udpHost = patch.udpHost.trim();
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
      refreshToken: null,
      tokenExpiresAtMs: null,
      refreshTimer: null,
      udpSocket: null,
      udpSessionId: null,
      userId: cleanUser,
      sessionKey: null,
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
      cooldownUntilByRoom: new Map(),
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
    refreshToken: string | null;
    expiresIn: number;
    confirmedUser: string;
    balance: number;
    data: Record<string, unknown>;
  }> {
    const loginUrl = `${this.config.restBaseUrl}/v1/login`;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 15_000);
    let httpStatus = 0;
    let responseData: Record<string, unknown>;
    try {
      const res = await fetch(loginUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username, password, invisible }),
        signal: controller.signal,
      });
      clearTimeout(timeout);
      httpStatus = res.status;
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
    return { token, refreshToken, expiresIn, confirmedUser, balance, data: dataObj };
  }

  public async loginAccount(params: {
    username: string;
    password: string;
    invisible?: boolean;
    slotIndex?: number | null;
    connectUdp?: boolean;
  }): Promise<MigPyAccountState> {
    const acc = this.getOrCreateAccount(params);
    acc.manualDisconnect = false;
    acc.autoReconnect = true;
    acc.lastError = null;
    acc.lastErrorCode = null;
    acc.phase = 'rest_logging_in';
    this.emitNow();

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
      acc.refreshToken = res.refreshToken;
      acc.tokenExpiresAtMs = Date.now() + res.expiresIn * 1000;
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
        extra: res.data,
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
          token: '[REDACTED]',
        },
      });

      this.scheduleTokenRefresh(acc, res.expiresIn);

      if (params.connectUdp !== false) {
        this.startUdpHandshake(acc, 0);
      } else {
        acc.phase = 'disconnected';
      }

      this.emitNow();
      return this.getSnapshot().accounts.find((a) => a.id === acc.id)!;
    } catch (err) {
      const typedErr = err as Error & { code?: string };
      acc.phase = 'error';
      acc.lastError = typedErr.message;
      acc.lastErrorCode = typedErr.code || 'REST_LOGIN_FAILED';
      acc.token = null;
      acc.refreshToken = null;
      this.addLog({
        direction: 'recv',
        accountId: acc.id,
        username: acc.username,
        channel: 'REST',
        frameType: `POST /v1/login -> ${acc.lastErrorCode}`,
        payload: { error: acc.lastErrorCode, message: typedErr.message },
      });
      this.emitNow();
      throw err;
    }
  }

  public async loginSlotsBatch(
    slots: Array<{ slotIndex: number; username: string; password: string; invisible?: boolean }>
  ): Promise<{ succeeded: number; failed: Array<{ username: string; error: string }> }> {
    const valid = slots.filter((s) => s.username.trim() && s.password);
    if (valid.length === 0) {
      throw new Error('Isi minimal 1 username dan password.');
    }
    let succeeded = 0;
    const failed: Array<{ username: string; error: string }> = [];
    for (const slot of valid) {
      try {
        await this.loginAccount({
          username: slot.username.trim(),
          password: slot.password,
          invisible: Boolean(slot.invisible),
          slotIndex: slot.slotIndex,
          connectUdp: true,
        });
        succeeded += 1;
      } catch (err) {
        failed.push({
          username: slot.username.trim(),
          error: (err as Error).message,
        });
      }
    }
    return { succeeded, failed };
  }

  private scheduleTokenRefresh(acc: InternalAccount, expiresInSec: number): void {
    if (acc.refreshTimer) {
      clearTimeout(acc.refreshTimer);
      acc.refreshTimer = null;
    }
    if (!acc.refreshToken) return;
    const refreshDelayMs = Math.max(15_000, Math.round(expiresInSec * 0.75 * 1000));
    acc.refreshTimer = setTimeout(() => {
      acc.refreshTimer = null;
      void this.refreshAccountToken(acc.id).catch(() => {});
    }, refreshDelayMs);
  }

  public async refreshAccountToken(accountId: string): Promise<void> {
    const acc = this.accounts.get(accountId);
    if (!acc) throw new Error('Akun tidak ditemukan.');
    if (!acc.refreshToken) throw new Error('Refresh token tidak tersedia.');

    const candidates = [`${this.config.restBaseUrl}/v1/refresh`, `${this.config.restBaseUrl}/v1/auth/refresh`];
    let lastErrMsg = 'Gagal refresh token.';

    for (const url of candidates) {
      try {
        const res = await fetch(url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...(acc.token ? { Authorization: `Bearer ${acc.token}` } : {}),
          },
          body: JSON.stringify({ refreshToken: acc.refreshToken }),
        });
        const body = (await res.json()) as Record<string, unknown>;
        const data = (body.data && typeof body.data === 'object' ? body.data : {}) as Record<string, unknown>;
        if (res.ok && body.status === 'success' && typeof data.token === 'string') {
          acc.token = data.token;
          if (typeof data.refreshToken === 'string') acc.refreshToken = data.refreshToken;
          const expiresInSec =
            typeof data.expiresIn === 'number' && Number.isFinite(data.expiresIn) ? data.expiresIn : 300;
          acc.tokenExpiresAtMs = Date.now() + expiresInSec * 1000;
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
    if (acc.reconnectTimer) {
      clearTimeout(acc.reconnectTimer);
      acc.reconnectTimer = null;
    }
    if (acc.heartbeatTimer) {
      clearInterval(acc.heartbeatTimer);
      acc.heartbeatTimer = null;
    }
    if (acc.watchdogTimer) {
      clearInterval(acc.watchdogTimer);
      acc.watchdogTimer = null;
    }
    if (acc.pendingJoin) {
      clearTimeout(acc.pendingJoin.timeoutTimer);
      acc.pendingJoin.resolve(false);
      acc.pendingJoin = null;
    }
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
    acc.udpSessionId = null;
    acc.sessionKey = null;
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
  private startUdpHandshake(acc: InternalAccount, retryAttempt: number): void {
    if (!acc.token) {
      acc.phase = 'error';
      acc.lastError = 'Access token REST tidak tersedia.';
      this.emitNow();
      return;
    }

    this.closeUdpSocketOnly(acc);
    acc.authRetryCount = retryAttempt;
    acc.phase = 'udp_hello';
    acc.sequence = 1;
    acc.clientNonce = crypto.randomBytes(16);
    acc.lastError = null;
    acc.lastErrorCode = null;
    this.emitNow();

    const sock = dgram.createSocket('udp4');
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
  }

  private handleAuthOrConnectionFailure(acc: InternalAccount, reason: string): void {
    this.closeUdpSocketOnly(acc);
    if (acc.manualDisconnect) {
      acc.phase = 'disconnected';
      this.emitNow();
      return;
    }
    const nextRetry = acc.authRetryCount + 1;
    if (nextRetry < this.config.authMaxRetries) {
      const backoffMs = 2000 * Math.pow(2, acc.authRetryCount);
      acc.phase = 'reconnecting';
      acc.lastError = `${reason} Mencoba ulang (${nextRetry}/${this.config.authMaxRetries})...`;
      this.emitNow();
      acc.reconnectTimer = setTimeout(() => {
        acc.reconnectTimer = null;
        if (!acc.manualDisconnect && acc.token) {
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

  private sendDatagram(
    acc: InternalAccount,
    packet: Buffer,
    opcode: number,
    frameType: string,
    logPayload?: unknown
  ): void {
    if (!acc.udpSocket) throw new Error('Socket UDP belum aktif.');
    acc.udpSocket.send(packet, this.config.udpPort, this.config.udpHost, (err) => {
      if (err) {
        acc.lastError = `Gagal kirim datagram ${frameType}: ${err.message}`;
        this.scheduleEmit();
      }
    });
    if (opcode !== MIGPY_OPCODES.OP_HEARTBEAT) {
      this.addLog({
        direction: 'send',
        accountId: acc.id,
        username: acc.username,
        channel:
          opcode === MIGPY_OPCODES.OP_KICK || opcode === MIGPY_OPCODES.OP_SLASH_COMMAND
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

  private sendAuthenticatedFrame(params: {
    acc: InternalAccount;
    opcode: number;
    bodyFieldNumber: number;
    bodyBytes: Buffer;
    reliable: boolean;
    roomId: string;
    frameType: string;
    logPayload?: unknown;
  }): void {
    const { acc } = params;
    if (!acc.udpSocket || !acc.udpSessionId || !acc.sessionKey) {
      throw new Error(`Sesi UDP akun ${acc.username} belum terautentikasi.`);
    }
    const seq = acc.sequence++;
    const packet = buildAuthenticatedEnvelopeV4({
      sessionKey: acc.sessionKey,
      opcode: params.opcode,
      reliable: params.reliable,
      sessionId: acc.udpSessionId,
      sequence: seq,
      ack: 0,
      userId: acc.userId || acc.username,
      roomId: params.roomId,
      bodyFieldNumber: params.bodyFieldNumber,
      bodyBytes: params.bodyBytes,
    });
    this.sendDatagram(acc, packet, params.opcode, params.frameType, params.logPayload);
  }

  private handleUdpDatagram(acc: InternalAccount, raw: Buffer): void {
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
      this.emitNow();
      return;
    }

    // 2. OP_HELLO_OK (130 / 0x82) -> Session is CONNECTED & READY!
    if (opcode === MIGPY_OPCODES.HELLO_OK) {
      if (acc.authTimer) {
        clearTimeout(acc.authTimer);
        acc.authTimer = null;
      }
      const sessionIdVal = typeof env[4] === 'bigint' ? env[4] : 0n;
      const okBuf = env[13] instanceof Buffer ? env[13] : Buffer.alloc(0);
      const okFields = parseProtobufMap(okBuf);
      const sessionKey = okFields[2] instanceof Buffer ? okFields[2] : Buffer.alloc(0);
      const userId =
        okFields[5] instanceof Buffer
          ? okFields[5].toString('utf8').replace(/\0/g, '').trim()
          : acc.username;

      acc.udpSessionId = sessionIdVal;
      acc.sessionKey = sessionKey;
      acc.userId = userId || acc.username;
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
          if (!acc.joinedRooms.has(roomId)) {
            this.enqueueJoinRoom(acc, roomId);
          }
        }
      }
      return;
    }

    // 3. OP_PONG (131 / 0x83)
    if (opcode === MIGPY_OPCODES.OP_PONG) {
      acc.lastPongAt = nowIso();
      if (acc.lastPingSentPerfMs !== null) {
        acc.latencyMs = Math.max(1, Math.round(getPerfNow() - acc.lastPingSentPerfMs));
        acc.lastPingSentPerfMs = null;
      }
      this.addLog({
        direction: 'recv',
        accountId: acc.id,
        username: acc.username,
        channel: 'UDP',
        opcode,
        frameType: 'OP_PONG',
        payload: { latencyMs: acc.latencyMs },
      });
      this.scheduleEmit();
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
        this.handleAuthOrConnectionFailure(acc, `Gateway error (132): ${msg}`);
      } else {
        acc.lastError = msg;
        if (acc.pendingJoin) {
          clearTimeout(acc.pendingJoin.timeoutTimer);
          acc.pendingJoin.resolve(false);
          acc.pendingJoin = null;
        }
        this.emitNow();
      }
      return;
    }

    // 5. OP_ROOM_STATE (137 / 0x89) -> Room Join / Roster Snapshot
    if (opcode === MIGPY_OPCODES.OP_ROOM_STATE) {
      const stateBuf = env[22] instanceof Buffer ? env[22] : env[20] instanceof Buffer ? env[20] : Buffer.alloc(0);
      const stateMap = parseProtobufMap(stateBuf);
      const roomIdFromState =
        stateMap[1] instanceof Buffer ? stateMap[1].toString('utf8').replace(/\0/g, '').trim() : '';
      const roomId = roomIdFromState || acc.pendingJoin?.roomId || acc.activeRoom || 'unknown';
      const members = parseRoomStateMembers(stateBuf);

      const participants: RoomParticipant[] = members.map((m) => ({
        username: m.username,
        role: m.role,
        badge: m.badge || undefined,
      }));

      acc.joinedRooms.add(roomId);
      acc.desiredRooms.add(roomId);
      acc.activeRoom = roomId;

      if (acc.pendingJoin && acc.pendingJoin.roomId.toLowerCase() === roomId.toLowerCase()) {
        clearTimeout(acc.pendingJoin.timeoutTimer);
        acc.pendingJoin.resolve(true);
        acc.pendingJoin = null;
      }

      this.rooms.set(roomId, {
        roomId,
        roomName: roomId,
        owner: '',
        description: '',
        users: participants,
        updatedAt: nowIso(),
        queriedBy: acc.username,
      });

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
      this.emitNow();
      return;
    }

    // 6. OP_ROOM_EVENT (133 / 0x85) -> Inbound room chat message
    if (opcode === MIGPY_OPCODES.OP_ROOM_EVENT) {
      const roomEvBuf = env[22] instanceof Buffer ? env[22] : Buffer.alloc(0);
      const sub = parseProtobufMap(roomEvBuf);
      const roomId =
        sub[1] instanceof Buffer ? sub[1].toString('utf8').replace(/\0/g, '').trim() : acc.activeRoom || 'unknown';
      const wireBuf = sub[2] instanceof Buffer ? sub[2] : Buffer.alloc(0);
      const wireSub = parseProtobufMap(wireBuf);
      const txt = wireSub[5] instanceof Buffer ? wireSub[5].toString('utf8') : '';
      const sender =
        wireSub[6] instanceof Buffer
          ? wireSub[6].toString('utf8').trim()
          : sub[3] instanceof Buffer
            ? sub[3].toString('utf8').trim()
            : 'room';

      if (txt) {
        this.addRoomEvent({
          roomId,
          action: 'message',
          username: sender || 'room',
          text: txt,
          receivedBy: acc.username,
        });
      }
      this.addLog({
        direction: 'recv',
        accountId: acc.id,
        username: acc.username,
        channel: 'APP_FRAME',
        opcode,
        frameType: 'OP_ROOM_EVENT',
        payload: { roomId, sender, text: txt },
      });
      return;
    }

    // 7. OP_APP_EVENT (138 / 0x8A)
    if (opcode === MIGPY_OPCODES.OP_APP_EVENT) {
      const appBuf = env[20] instanceof Buffer ? env[20] : env[25] instanceof Buffer ? env[25] : Buffer.alloc(0);
      const jsonEv = decodeAppEventJson(appBuf);
      if (jsonEv) {
        this.handleAppJsonEvent(acc, jsonEv);
        return;
      }
      const sub = parseProtobufMap(appBuf);
      const evtName = sub[1] instanceof Buffer ? sub[1].toString('utf8').replace(/\0/g, '').trim() : '';
      const errName = sub[2] instanceof Buffer ? sub[2].toString('utf8').replace(/\0/g, '').trim() : '';
      this.addLog({
        direction: 'recv',
        accountId: acc.id,
        username: acc.username,
        channel: 'APP_FRAME',
        opcode,
        frameType: 'OP_APP_EVENT',
        payload: { event: evtName, error: errName || null },
      });
      if (errName) {
        acc.lastErrorCode = errName;
        acc.lastError = errName;
        this.addRoomEvent({
          roomId: acc.activeRoom || 'system',
          action: 'error',
          username: acc.username,
          text: errName,
          errorCode: errName,
          receivedBy: acc.username,
        });
        this.emitNow();
      }
      return;
    }

    // 8. OP_KICK_VOTE_STATUS (139 / 0x8B) & OP_KICK_RESULT (140 / 0x8C)
    if (opcode === MIGPY_OPCODES.OP_KICK_VOTE_STATUS || opcode === MIGPY_OPCODES.OP_KICK_RESULT) {
      const bodyBuf = env[20] instanceof Buffer ? env[20] : env[22] instanceof Buffer ? env[22] : env[25] instanceof Buffer ? env[25] : Buffer.alloc(0);
      const sub = parseProtobufMap(bodyBuf);
      const txt =
        sub[1] instanceof Buffer ? sub[1].toString('utf8') : sub[3] instanceof Buffer ? sub[3].toString('utf8') : opName;
      this.addLog({
        direction: 'recv',
        accountId: acc.id,
        username: acc.username,
        channel: 'SLASH_CMD',
        opcode,
        frameType: opName,
        payload: { info: txt },
      });
      this.addRoomEvent({
        roomId: acc.activeRoom || 'system',
        action: opcode === MIGPY_OPCODES.OP_KICK_RESULT ? 'kicked' : 'system',
        username: acc.username,
        text: `${opName}: ${txt}`,
        receivedBy: acc.username,
      });
      return;
    }

    this.addLog({
      direction: 'recv',
      accountId: acc.id,
      username: acc.username,
      channel: 'UDP',
      opcode,
      frameType: opName,
      payload: { bytes: raw.length },
    });
  }

  private handleAppJsonEvent(acc: InternalAccount, ev: Record<string, unknown>): void {
    const eventName = typeof ev.event === 'string' ? ev.event : '';
    const data = (ev.data && typeof ev.data === 'object' ? ev.data : {}) as Record<string, unknown>;
    const errCode = typeof ev.error === 'string' ? ev.error : typeof data.error === 'string' ? data.error : '';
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
      acc.lastErrorCode = errCode;
      acc.lastError = typeof data.message === 'string' ? `${errCode}: ${data.message}` : errCode;
      this.emitNow();
    }
  }

  private sendPingForAccount(acc: InternalAccount): void {
    if (acc.phase !== 'ready' || !acc.udpSocket || !acc.udpSessionId || !acc.sessionKey) return;
    const pingBody = encodePingBody(acc.clientNonce);
    acc.lastPingSentPerfMs = getPerfNow();
    acc.lastPingSentAt = nowIso();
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

  private startKeepAliveAndWatchdog(acc: InternalAccount): void {
    if (acc.heartbeatTimer) clearInterval(acc.heartbeatTimer);
    if (acc.watchdogTimer) clearInterval(acc.watchdogTimer);

    acc.lastIncomingAtMs = Date.now();
    acc.heartbeatTimer = setInterval(() => {
      if (acc.phase !== 'ready' || !acc.udpSocket) return;
      try {
        this.sendPingForAccount(acc);
        this.scheduleEmit();
      } catch {
        // watchdog handles dead link
      }
    }, this.config.heartbeatIntervalMs);

    acc.watchdogTimer = setInterval(() => {
      if (acc.phase !== 'ready' || acc.manualDisconnect) return;
      const lastIn = acc.lastIncomingAtMs ?? 0;
      if (Date.now() - lastIn >= this.config.watchdogTimeoutMs) {
        this.closeUdpSocketOnly(acc);
        if (!acc.manualDisconnect && acc.autoReconnect && acc.token) {
          acc.phase = 'reconnecting';
          acc.reconnectAttempt += 1;
          acc.lastError = 'Watchdog timeout 90s. Menyambungkan ulang...';
          this.emitNow();
          acc.reconnectTimer = setTimeout(() => {
            acc.reconnectTimer = null;
            if (!acc.manualDisconnect && acc.token) {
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
  public async fetchRoomUsers(roomIdRaw: string): Promise<RoomDetails> {
    const roomId = roomIdRaw.trim();
    if (!roomId) throw new Error('Nama Room wajib diisi.');

    const authAcc = Array.from(this.accounts.values()).find((a) => Boolean(a.token));
    if (!authAcc?.token) {
      throw new Error('Login minimal 1 akun terlebih dahulu untuk mengambil LIST USER.');
    }

    const url = `${this.config.restBaseUrl}/v1/rooms/${encodeURIComponent(roomId)}/users`;
    const res = await fetch(url, {
      method: 'GET',
      headers: { Authorization: `Bearer ${authAcc.token}` },
    });
    const body = (await res.json()) as Record<string, unknown>;
    if (!res.ok) {
      const dataObj = (body.data && typeof body.data === 'object' ? body.data : {}) as Record<string, unknown>;
      const msg = typeof dataObj.message === 'string' ? dataObj.message : `Gagal mengambil daftar user (${res.status})`;
      throw new Error(msg);
    }

    const rawData = body.data;
    const rawUsers = Array.isArray(rawData)
      ? rawData
      : rawData && typeof rawData === 'object' && Array.isArray((rawData as Record<string, unknown>).users)
        ? ((rawData as Record<string, unknown>).users as unknown[])
        : [];

    const participants: RoomParticipant[] = rawUsers
      .filter((u): u is Record<string, unknown> => Boolean(u && typeof u === 'object'))
      .map((u) => ({
        username: String(u.username || u.name || u.id || '').trim(),
        role: typeof u.role === 'string' || typeof u.role === 'number' ? u.role : undefined,
        level: typeof u.level === 'number' ? u.level : typeof u.userLevel === 'number' ? u.userLevel : undefined,
        status: typeof u.status === 'string' ? u.status : undefined,
        badge: typeof u.badge === 'string' ? u.badge : undefined,
      }))
      .filter((p) => p.username.length > 0);

    const details: RoomDetails = {
      roomId,
      roomName: roomId,
      owner: '',
      description: '',
      users: participants,
      updatedAt: nowIso(),
      queriedBy: authAcc.username,
    };
    this.rooms.set(roomId, details);
    this.addLog({
      direction: 'recv',
      accountId: authAcc.id,
      username: authAcc.username,
      channel: 'REST',
      frameType: `GET /v1/rooms/${roomId}/users`,
      payload: { roomId, count: participants.length },
    });
    this.emitNow();
    return details;
  }

  /**
   * Join Room via OP_JOIN (Opcode 5, Field 21 RoomRef, reliable=true)
   */
  public joinRoom(roomIdRaw: string, accountId?: string): void {
    const roomId = roomIdRaw.trim();
    if (!roomId) throw new Error('Nama Room wajib diisi.');

    const cleanAccountId = accountId && accountId !== 'ALL' ? accountId : undefined;
    const targets = cleanAccountId
      ? [this.accounts.get(cleanAccountId)].filter((a): a is InternalAccount => Boolean(a))
      : Array.from(this.accounts.values()).filter((a) => a.phase === 'ready');

    if (targets.length === 0) {
      throw new Error('Belum ada akun dengan sesi UDP ready.');
    }

    for (const acc of targets) {
      if (acc.phase !== 'ready') continue;
      acc.desiredRooms.add(roomId);
      this.enqueueJoinRoom(acc, roomId);
    }
  }

  private enqueueJoinRoom(acc: InternalAccount, roomId: string): void {
    if (!acc.joinQueue.includes(roomId) && acc.pendingJoin?.roomId !== roomId) {
      acc.joinQueue.push(roomId);
    }
    void this.processJoinQueue(acc);
  }

  private async processJoinQueue(acc: InternalAccount): Promise<void> {
    if (acc.pendingJoin || acc.joinQueue.length === 0 || acc.phase !== 'ready') return;
    const nextRoom = acc.joinQueue.shift()!;

    await new Promise<boolean>((resolve) => {
      const timeoutTimer = setTimeout(() => {
        if (acc.pendingJoin && acc.pendingJoin.roomId === nextRoom) {
          acc.pendingJoin = null;
          acc.lastError = `Join room "${nextRoom}" timeout (10s).`;
          acc.lastErrorCode = 'JOIN_TIMEOUT';
          this.emitNow();
        }
        resolve(false);
      }, this.config.joinTimeoutMs);

      acc.pendingJoin = { roomId: nextRoom, resolve, timeoutTimer };

      const bodyBytes = encodeRoomRefBody(nextRoom);
      try {
        this.sendAuthenticatedFrame({
          acc,
          opcode: MIGPY_OPCODES.OP_JOIN,
          bodyFieldNumber: 21,
          bodyBytes,
          reliable: true,
          roomId: nextRoom,
          frameType: 'OP_JOIN',
          logPayload: { roomId: nextRoom },
        });
      } catch (err) {
        clearTimeout(timeoutTimer);
        acc.pendingJoin = null;
        acc.lastError = (err as Error).message;
        resolve(false);
      }
    });

    if (acc.joinQueue.length > 0 && acc.phase === 'ready') {
      void this.processJoinQueue(acc);
    }
  }

  /**
   * Leave Room via OP_LEAVE (Opcode 6, Field 21 RoomRef, reliable=true)
   */
  public leaveRoom(roomIdRaw: string, accountId?: string): void {
    const roomId = roomIdRaw.trim();
    if (!roomId) throw new Error('Nama Room wajib diisi.');
    const roomLower = roomId.toLowerCase();

    const cleanAccountId = accountId && accountId !== 'ALL' ? accountId : undefined;
    const matched = cleanAccountId
      ? [this.accounts.get(cleanAccountId)].filter((a): a is InternalAccount => Boolean(a))
      : Array.from(this.accounts.values()).filter(
          (a) =>
            a.phase === 'ready' ||
            Array.from(a.joinedRooms).some((r) => r.toLowerCase() === roomLower) ||
            Array.from(a.desiredRooms).some((r) => r.toLowerCase() === roomLower) ||
            a.joinQueue.some((r) => r.toLowerCase() === roomLower) ||
            a.pendingJoin?.roomId.toLowerCase() === roomLower
        );

    const targets =
      !cleanAccountId && matched.length === 0 && this.accounts.size > 0
        ? Array.from(this.accounts.values())
        : matched;

    if (targets.length === 0) {
      throw new Error('Belum ada akun yang terdaftar atau aktif.');
    }

    for (const acc of targets) {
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
      if (acc.pendingJoin?.roomId.toLowerCase() === roomLower) {
        clearTimeout(acc.pendingJoin.timeoutTimer);
        acc.pendingJoin.resolve(false);
        acc.pendingJoin = null;
      }
      for (const r of Array.from(acc.joinedRooms)) {
        if (r.toLowerCase() === roomLower) acc.joinedRooms.delete(r);
      }
      for (const r of Array.from(acc.desiredRooms)) {
        if (r.toLowerCase() === roomLower) acc.desiredRooms.delete(r);
      }
      acc.joinQueue = acc.joinQueue.filter((r) => r.toLowerCase() !== roomLower);
      if (acc.activeRoom?.toLowerCase() === roomLower) {
        acc.activeRoom = Array.from(acc.joinedRooms)[0] ?? null;
      }
      this.addRoomEvent({
        roomId,
        action: 'left',
        username: acc.username,
        text: `${acc.username} keluar dari room ${roomId}.`,
        receivedBy: acc.username,
      });
    }
    this.emitNow();
  }

  /**
   * Send Room Message (OP_ROOM_MESSAGE / Opcode 7, Field 22) or '/' Kick / Slash Command
   */
  public sendRoomMessage(params: {
    accountId: string;
    roomId: string;
    content: string;
  }): { kind: 'text' | 'slash_command'; sentCount: number } {
    const roomId = params.roomId.trim();
    if (!roomId) throw new Error('Nama Room wajib diisi.');
    const text = params.content.trim();
    if (!text) throw new Error('Isi pesan tidak boleh kosong.');

    const targets =
      params.accountId === 'ALL'
        ? Array.from(this.accounts.values()).filter((a) => a.phase === 'ready' && Boolean(a.udpSocket))
        : [this.accounts.get(params.accountId)].filter((a): a is InternalAccount => Boolean(a));

    if (targets.length === 0) {
      throw new Error('Belum ada socket UDP yang siap.');
    }

    if (text.startsWith('/')) {
      const rawCmd = text.slice(1).trim();
      const firstSpace = rawCmd.search(/\s+/);
      const command = (firstSpace === -1 ? rawCmd : rawCmd.slice(0, firstSpace)).toLowerCase();
      const args = firstSpace === -1 ? '' : rawCmd.slice(firstSpace).trim();
      for (const acc of targets) {
        if (command === 'kick' && args) {
          this.sendKickCommand({ accountId: acc.id, roomId, target: args });
        } else {
          this.sendSlashCommand({ accountId: acc.id, roomId, command, args });
        }
      }
      return { kind: 'slash_command', sentCount: targets.length };
    }

    const bodyBytes = encodeRoomMessageBody(roomId, text);
    for (const acc of targets) {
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
      this.addRoomEvent({
        roomId,
        action: 'message',
        username: acc.username,
        text,
        receivedBy: acc.username,
      });
    }
    this.emitNow();
    return { kind: 'text', sentCount: targets.length };
  }

  /**
   * Kick Command (OP_KICK / Opcode 15, Field 20 KickCommand)
   */
  public sendKickCommand(params: {
    accountId: string;
    roomId: string;
    target: string;
    reason?: string;
  }): void {
    const acc = this.accounts.get(params.accountId);
    if (!acc || acc.phase !== 'ready') {
      throw new Error('Socket akun belum siap.');
    }
    const kickBody = encodeKickCommandBody({
      roomId: params.roomId.trim(),
      initiator: acc.userId || acc.username,
      target: params.target.trim(),
      reason: params.reason?.trim() || undefined,
    });
    this.sendAuthenticatedFrame({
      acc,
      opcode: MIGPY_OPCODES.OP_KICK,
      bodyFieldNumber: 20,
      bodyBytes: kickBody,
      reliable: true,
      roomId: params.roomId.trim(),
      frameType: 'OP_KICK',
      logPayload: { roomId: params.roomId.trim(), target: params.target.trim() },
    });
    acc.kicksSent += 1;
    this.scheduleEmit();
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
    const encoded = encodeSlashCommandProtobuf({
      roomId: params.roomId.trim(),
      command: cleanCommand,
      args: params.args.trim(),
      target: params.target?.trim() || undefined,
    });
    this.sendAuthenticatedFrame({
      acc,
      opcode: MIGPY_OPCODES.OP_SLASH_COMMAND,
      bodyFieldNumber: 20,
      bodyBytes: encoded,
      reliable: true,
      roomId: params.roomId.trim(),
      frameType: `/${cleanCommand}`,
      logPayload: { roomId: params.roomId.trim(), command: cleanCommand, args: params.args.trim() },
    });
    if (cleanCommand === 'kick') acc.kicksSent += 1;
    this.emitNow();
  }

  public updateVoteKickConfig(patch: Partial<VoteKickConfig>): VoteKickConfig {
    if (typeof patch.roomId === 'string') this.voteKickConfig.roomId = patch.roomId.trim();
    if (typeof patch.timerKickAllMs === 'number' && Number.isFinite(patch.timerKickAllMs)) {
      this.voteKickConfig.timerKickAllMs = Math.max(0, Math.min(600_000, Math.floor(patch.timerKickAllMs)));
    }
    if (typeof patch.kickLimitPerSec === 'number' && Number.isFinite(patch.kickLimitPerSec)) {
      this.voteKickConfig.kickLimitPerSec = Math.max(1, Math.min(500, Math.floor(patch.kickLimitPerSec)));
    }
    if (typeof patch.delaySocketMs === 'number' && Number.isFinite(patch.delaySocketMs)) {
      this.voteKickConfig.delaySocketMs = Math.max(0, Math.min(10_000, Math.floor(patch.delaySocketMs)));
    }
    if (typeof patch.delayTargetMs === 'number' && Number.isFinite(patch.delayTargetMs)) {
      this.voteKickConfig.delayTargetMs = Math.max(0, Math.min(10_000, Math.floor(patch.delayTargetMs)));
    }
    if (typeof patch.delayMs === 'number' && Number.isFinite(patch.delayMs)) {
      this.voteKickConfig.delayMs = Math.max(0, Math.min(10_000, Math.floor(patch.delayMs)));
    }
    if (typeof patch.loopCount === 'number' && Number.isFinite(patch.loopCount)) {
      this.voteKickConfig.loopCount = Math.max(1, Math.min(500, Math.floor(patch.loopCount)));
    }
    if (patch.targetOrder === 'ascending' || patch.targetOrder === 'descending' || patch.targetOrder === 'random') {
      this.voteKickConfig.targetOrder = patch.targetOrder;
    }
    if (patch.kickMethod === 'loop-tail' || patch.kickMethod === 'rotary') {
      this.voteKickConfig.kickMethod = patch.kickMethod;
    }
    if (typeof patch.socketDelayApply === 'number' && Number.isFinite(patch.socketDelayApply)) {
      this.voteKickConfig.socketDelayApply = Math.max(1, Math.min(10, Math.floor(patch.socketDelayApply)));
    }
    if (typeof patch.targetDelayApply === 'number' && Number.isFinite(patch.targetDelayApply)) {
      this.voteKickConfig.targetDelayApply = Math.max(1, Math.min(10, Math.floor(patch.targetDelayApply)));
    }
    if (Array.isArray(patch.targets)) {
      this.voteKickConfig.targets = Array.from(
        new Set(patch.targets.map((t) => String(t).trim()).filter(Boolean))
      );
    }
    if (Array.isArray(patch.whitelist)) {
      this.voteKickConfig.whitelist = Array.from(
        new Set(patch.whitelist.map((t) => String(t).trim()).filter(Boolean))
      );
    }
    this.scheduleEmit();
    return { ...this.voteKickConfig };
  }

  public async runVoteKick(override?: Partial<VoteKickConfig>): Promise<{ sent: number }> {
    if (override) this.updateVoteKickConfig(override);
    if (this.voteKickRun.running) throw new Error('Proses KICK ALL masih berjalan.');

    const roomId = this.voteKickConfig.roomId.trim();
    if (!roomId) throw new Error('Nama ROOM wajib diisi.');

    const readyAccounts = Array.from(this.accounts.values()).filter((a) => a.phase === 'ready');
    if (readyAccounts.length === 0) {
      throw new Error('Socket Ready: 0. Login dan pastikan koneksi UDP berhasil.');
    }

    const whitelistSet = new Set(this.voteKickConfig.whitelist.map((w) => w.toLowerCase()));
    const selfSet = new Set(Array.from(this.accounts.values()).map((a) => a.username.toLowerCase()));
    const rawTargets = this.voteKickConfig.targets.filter(
      (t) => !whitelistSet.has(t.toLowerCase()) && !selfSet.has(t.toLowerCase())
    );
    if (rawTargets.length === 0) {
      throw new Error('Daftar TARGET kosong (tap user di daftar USER untuk memilih target).');
    }

    const loops = Math.max(1, this.voteKickConfig.loopCount);
    const kickLimit = Math.max(1, this.voteKickConfig.kickLimitPerSec);
    const delaySocketMs = Math.max(0, this.voteKickConfig.delaySocketMs);
    const delayTargetMs = Math.max(0, this.voteKickConfig.delayTargetMs);
    const socketDelayApply = Math.max(1, this.voteKickConfig.socketDelayApply);
    const targetDelayApply = Math.max(1, this.voteKickConfig.targetDelayApply);
    const startDelayMs = Math.max(0, this.voteKickConfig.timerKickAllMs);

    this.cancelVoteKick = false;
    this.voteKickRun = {
      running: true,
      sent: 0,
      succeeded: 0,
      failed: 0,
      currentLoop: 0,
      totalLoops: loops,
      startedAt: nowIso(),
      lastResult:
        startDelayMs > 0
          ? `Menunggu timer ${startDelayMs}ms sebelum ${this.voteKickConfig.kickMethod.toUpperCase()} (${loops} loop)...`
          : `Menjalankan ${this.voteKickConfig.kickMethod.toUpperCase()} OP_KICK (${loops} loop)...`,
    };
    this.emitNow();

    try {
      // Optional startup timer delay (interruptible by stopVoteKick)
      if (startDelayMs > 0) {
        const deadline = Date.now() + startDelayMs;
        while (!this.cancelVoteKick && Date.now() < deadline) {
          await sleep(Math.min(100, deadline - Date.now()));
        }
      }

      const sendTimestamps: number[] = [];
      let socketOps = 0;
      let targetOps = 0;

      const enforceRateLimit = async () => {
        const now = Date.now();
        while (sendTimestamps.length > 0 && now - sendTimestamps[0] >= 1000) {
          sendTimestamps.shift();
        }
        if (sendTimestamps.length >= kickLimit) {
          const wait = Math.max(1, 1000 - (now - sendTimestamps[0]));
          await sleep(wait);
          const after = Date.now();
          while (sendTimestamps.length > 0 && after - sendTimestamps[0] >= 1000) {
            sendTimestamps.shift();
          }
        }
        sendTimestamps.push(Date.now());
      };

      // LOOP = pengulangan putaran kick
      for (let loop = 1; loop <= loops; loop++) {
        if (this.cancelVoteKick) break;
        this.voteKickRun.currentLoop = loop;
        this.voteKickRun.lastResult = `Putaran ${loop}/${loops} (${this.voteKickConfig.kickMethod})...`;
        this.scheduleEmit();

        const orderedTargets = orderTargets(rawTargets, this.voteKickConfig.targetOrder);

        for (let targetIdx = 0; targetIdx < orderedTargets.length; targetIdx++) {
          if (this.cancelVoteKick) break;
          const target = orderedTargets[targetIdx];

          for (let sockIdx = 0; sockIdx < readyAccounts.length; sockIdx++) {
            if (this.cancelVoteKick) break;
            const acc =
              this.voteKickConfig.kickMethod === 'rotary'
                ? readyAccounts[(sockIdx + targetIdx + loop - 1) % readyAccounts.length]
                : readyAccounts[sockIdx];

            await enforceRateLimit();
            if (this.cancelVoteKick) break;

            try {
              this.sendKickCommand({ accountId: acc.id, roomId, target, reason: 'KickAll' });
              this.voteKickRun.sent += 1;
              this.voteKickRun.succeeded += 1;
            } catch {
              this.voteKickRun.failed += 1;
            }

            socketOps += 1;
            // DELAY SOCKET = jeda antar socket
            const isLastSocketInTarget = sockIdx === readyAccounts.length - 1;
            if (!isLastSocketInTarget && delaySocketMs > 0 && socketOps % socketDelayApply === 0) {
              await sleep(delaySocketMs);
            }
          }

          targetOps += 1;
          // DELAY TARGET = jeda antar target
          const isLastActionOverall =
            loop === loops && targetIdx === orderedTargets.length - 1;
          if (!isLastActionOverall && delayTargetMs > 0 && targetOps % targetDelayApply === 0) {
            await sleep(delayTargetMs);
          }
        }
      }

      this.voteKickRun.lastResult = this.cancelVoteKick
        ? `Dihentikan (${this.voteKickRun.sent} kick terkirim, loop ${this.voteKickRun.currentLoop}/${loops}).`
        : `Selesai ${loops} putaran (${this.voteKickRun.sent} kick terkirim).`;
      return { sent: this.voteKickRun.sent };
    } finally {
      this.voteKickRun.running = false;
      this.emitNow();
    }
  }

  public stopVoteKick(): void {
    this.cancelVoteKick = true;
    this.voteKickRun.running = false;
    this.voteKickRun.lastResult = 'Dihentikan oleh pengguna.';
    this.emitNow();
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
      try {
        const res = await fetch(url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...(this.bankToken ? { Authorization: `Bearer ${this.bankToken}` } : {}),
          },
          body: JSON.stringify({ refreshToken: this.bankRefreshToken }),
        });
        const body = (await res.json()) as Record<string, unknown>;
        const data = (body.data && typeof body.data === 'object' ? body.data : {}) as Record<string, unknown>;
        if (res.ok && typeof data.token === 'string') {
          this.bankToken = data.token;
          if (typeof data.refreshToken === 'string') this.bankRefreshToken = data.refreshToken;
          const expiresInSec =
            typeof data.expiresIn === 'number' && Number.isFinite(data.expiresIn) ? data.expiresIn : 300;
          this.scheduleBankTokenRefresh(expiresInSec);
          return true;
        }
        if (res.status !== 404) break;
      } catch {
        // try next
      }
    }
    return false;
  }

  public async loginBank(usernameRaw: string, password: string): Promise<BankAccountState> {
    const username = usernameRaw.trim();
    if (!username || !password) throw new Error('Username dan Password Bank wajib diisi.');
    try {
      const res = await this.restLoginCall(username, password, false);
      this.bankToken = res.token;
      this.bankRefreshToken = res.refreshToken;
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
        payload: { username: res.confirmedUser, balance: res.balance },
      });
      this.emitNow();
      return { ...this.bankState };
    } catch (err) {
      this.bankToken = null;
      this.bankRefreshToken = null;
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
    this.bankRefreshToken = null;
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
    this.flatRun.statusText = 'Bank belum login.';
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
    toUsername: string;
    amount: number;
    pin: string;
    senderLabel: string;
    isBank?: boolean;
  }): Promise<{ ok: boolean; balanceAfter?: number; error?: string }> {
    const url = `${this.config.restBaseUrl}/v1/transfer`;
    const attemptTransfer = async (tokenToUse: string): Promise<{
      httpStatus: number;
      resOk: boolean;
      body: Record<string, unknown>;
    }> => {
      const securityToken = computeTransferSecurityToken(params.toUsername, tokenToUse);
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${tokenToUse}`,
        },
        body: JSON.stringify({
          toUsername: params.toUsername,
          amount: params.amount,
          token: securityToken,
          pin: params.pin,
        }),
      });
      let body: Record<string, unknown> = {};
      try {
        body = (await res.json()) as Record<string, unknown>;
      } catch {
        body = {};
      }
      return { httpStatus: res.status, resOk: res.ok, body };
    };

    try {
      let resp = await attemptTransfer(params.senderToken);
      if (resp.httpStatus === 401 && params.isBank && (await this.refreshBankToken()) && this.bankToken) {
        resp = await attemptTransfer(this.bankToken);
      }

      const dataObj = (
        resp.body.data && typeof resp.body.data === 'object' ? resp.body.data : {}
      ) as Record<string, unknown>;

      if (
        resp.resOk &&
        !resp.body.error &&
        resp.body.status !== 'error' &&
        resp.body.status !== 'fail'
      ) {
        const balanceAfter = this.extractExplicitBalance(dataObj);
        this.addLog({
          direction: 'recv',
          accountId: params.isBank ? 'bank' : 'transfer',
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
            : typeof resp.body.error === 'string'
              ? resp.body.error
              : `Transfer gagal (HTTP ${resp.httpStatus})`;
      const msg =
        resp.httpStatus === 404
          ? `${serverMsg} (Endpoint POST /v1/transfer belum aktif/tersedia di ${this.config.restBaseUrl})`
          : serverMsg;
      this.addLog({
        direction: 'recv',
        accountId: params.isBank ? 'bank' : 'transfer',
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
        accountId: params.isBank ? 'bank' : 'transfer',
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
    const token =
      params.target === 'bank'
        ? this.bankToken
        : this.accounts.get(params.target)?.token ?? null;
    if (!token) throw new Error('Akun belum login.');
    const res = await fetch(`${this.config.restBaseUrl}/v1/transfer/pin`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ password: params.password, newPin: params.newPin }),
    });
    const body = (await res.json()) as Record<string, unknown>;
    if (!res.ok) {
      const dataObj = (body.data && typeof body.data === 'object' ? body.data : {}) as Record<string, unknown>;
      throw new Error(typeof dataObj.message === 'string' ? dataObj.message : 'Gagal set PIN transfer.');
    }
  }

  public async runFlatTransfer(params: {
    pin: string;
    targetAmount: number;
    slotUsernames: Array<{ slotIndex: number; username: string }>;
  }): Promise<FlatRunState> {
    if (!this.bankState.loggedIn || !this.bankToken) {
      throw new Error('Login akun Bank terlebih dahulu.');
    }
    const pin = params.pin.trim();
    if (!pin) throw new Error('Masukkan PIN transfer Bank.');
    const targetAmount = Math.max(1, Math.floor(params.targetAmount));

    const validSlots = params.slotUsernames.filter((s) => s.username.trim().length > 0);
    if (validSlots.length === 0) {
      throw new Error('Tidak ada username troop yang terisi.');
    }

    const rows: FlatTransferRow[] = validSlots.map((s) => {
      const acc = Array.from(this.accounts.values()).find(
        (a) => a.username.toLowerCase() === s.username.trim().toLowerCase()
      );
      return {
        slotIndex: s.slotIndex,
        username: s.username.trim(),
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

    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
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
        senderToken: this.bankToken,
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
        row.status = 'error';
        row.message = result.error || 'Transfer gagal';
        this.flatRun.failCount += 1;
      }
      this.emitNow();
    }

    this.flatRun.running = false;
    const firstErr = rows.find((r) => r.status === 'error')?.message;
    this.flatRun.statusText =
      this.flatRun.failCount > 0 && firstErr
        ? `FLAT selesai: ${this.flatRun.successCount} berhasil, ${this.flatRun.failCount} gagal (${firstErr}).`
        : `FLAT selesai: ${this.flatRun.successCount} berhasil, ${this.flatRun.failCount} gagal.`;
    this.emitNow();
    return { ...this.flatRun };
  }

  public async runEvenOutBalanceTroop(params: { pin: string }): Promise<FlatRunState> {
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

    const donors = loggedTroops
      .filter((a) => a.balance > avg)
      .map((a) => ({ acc: a, excess: Math.floor(a.balance - avg) }));
    const receivers = loggedTroops
      .filter((a) => a.balance < avg)
      .map((a) => ({ acc: a, need: Math.floor(avg - a.balance) }));

    for (const recv of receivers) {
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
          toUsername: recv.acc.username,
          amount: sendAmt,
          pin,
          senderLabel: donor.acc.username,
        });
        if (res.ok) {
          donor.acc.balance -= sendAmt;
          recv.acc.balance += sendAmt;
          donor.excess -= sendAmt;
          recv.need -= sendAmt;
          this.flatRun.successCount += 1;
          const rRow = rows.find((r) => r.username === recv.acc.username);
          if (rRow) {
            rRow.message = `+${sendAmt} CR`;
            if (recv.need === 0) rRow.status = 'success';
          }
        } else {
          this.flatRun.failCount += 1;
          const rRow = rows.find((r) => r.username === recv.acc.username);
          if (rRow) {
            rRow.status = 'error';
            rRow.message = res.error || 'Transfer gagal';
          }
          break;
        }
        if (donor.excess <= 0) donors.shift();
        this.emitNow();
      }
    }

    for (const row of rows) {
      if (row.status === 'pending') {
        row.status = 'success';
        if (!row.message) row.message = 'Seimbang';
      }
    }
    this.flatRun.processedCount = rows.length;
    this.flatRun.running = false;
    const firstErr = rows.find((r) => r.status === 'error')?.message;
    this.flatRun.statusText =
      this.flatRun.failCount > 0 && firstErr
        ? `Even Out selesai: ${this.flatRun.successCount} berhasil, ${this.flatRun.failCount} gagal (${firstErr}).`
        : `Even Out selesai (target rata-rata ${avg}).`;
    this.emitNow();
    return { ...this.flatRun };
  }

  public logoutAccount(accountId: string): void {
    const acc = this.accounts.get(accountId);
    if (!acc) return;
    acc.manualDisconnect = true;
    acc.autoReconnect = false;

    for (const roomId of Array.from(acc.joinedRooms)) {
      try {
        this.leaveRoom(roomId, acc.id);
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
    acc.refreshToken = null;
    acc.tokenExpiresAtMs = null;
    acc.phase = 'disconnected';
    acc.joinedRooms.clear();
    acc.desiredRooms.clear();
    acc.activeRoom = null;
    this.emitNow();
  }

  public removeAccount(accountId: string): void {
    this.logoutAccount(accountId);
    this.accounts.delete(accountId);
    this.emitNow();
  }

  public disconnectAll(): void {
    this.stopVoteKick();
    for (const id of Array.from(this.accounts.keys())) {
      this.logoutAccount(id);
    }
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

  public destroy(): void {
    this.disconnectAll();
    if (this.broadcastTimer) {
      clearTimeout(this.broadcastTimer);
      this.broadcastTimer = null;
    }
    this.listeners.clear();
  }
}
