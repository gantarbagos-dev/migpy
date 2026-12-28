import 'dotenv/config';
import crypto from 'node:crypto';
import express from 'express';
import http from 'node:http';
import path from 'node:path';
import fs from 'node:fs';
import WebSocket, { WebSocketServer } from 'ws';
import { MigPyEngine } from './src/engine/migPyEngine.ts';
import {
  destroyAccessTimers,
  isAccessTokenStillValid,
  mountAccessControlRoutes,
  validateAccessRequest,
} from './src/server/accessControl.ts';
import type { FloodMode, MigPyEndpointConfig, VoteKickConfig } from './src/types.ts';

interface ClientSession {
  id: string;
  clientId: string;
  engine: MigPyEngine;
  activeWs: WebSocket | null;
  cleanCloseTimer: ReturnType<typeof setTimeout> | null;
  backpressureTimer: ReturnType<typeof setTimeout> | null;
  pendingBackpressureSnapshot: unknown;
  backpressureRetries: number;
  flushSnapshot: (snapshot: unknown) => void;
  unsubscribe: () => void;
  createdAt: number;
  lastActivityAt: number;
  disconnectedAt: number | null;
  destroyed: boolean;
  unlockedGuardFlood: boolean;
  accessToken: string;
  accessDeviceId: string;
  lastSentInstanceId: string;
  lastSentSnapshotSeq: number;
  lastSentFieldJson: Record<string, string> | null;
  lastWsSentAtMs: number;
  burstThrottleTimer: ReturnType<typeof setTimeout> | null;
  pendingBurstSnapshot: unknown;
}

interface AuthenticatedRequest extends express.Request {
  migSession?: ClientSession;
}

const SESSION_TOKEN_RE = /^[a-f0-9]{64}$/;
const CLIENT_ID_RE = /^[a-zA-Z0-9_-]{16,128}$/;
const MAX_SESSIONS = 200;
const CLEAN_CLOSE_GRACE_MS = 120_000;
const DISCONNECTED_SESSION_TTL_MS = 30 * 60 * 1000;
const IDLE_SESSION_TTL_MS = 6 * 60 * 60 * 1000;
const WS_AUTH_TIMEOUT_MS = 10_000;
const REAPER_INTERVAL_MS = 10_000;
const WS_BACKPRESSURE_HIGH_WATER_BYTES = 128 * 1024;
const WS_BACKPRESSURE_CRITICAL_BYTES = 256 * 1024;
const WS_BACKPRESSURE_BASE_DELAY_MS = 120;
const WS_BACKPRESSURE_MAX_DELAY_MS = 1_000;
const WS_BACKPRESSURE_MAX_RETRIES = 25;
const WS_KICK_BURST_THROTTLE_MS = 220;
const FEATURE_LOCK_PIN = (process.env.FEATURE_LOCK_PIN || '080390').trim();

function extractBearerToken(req: express.Request): string | null {
  const auth = req.headers.authorization;
  if (!auth || typeof auth !== 'string') return null;
  if (!auth.startsWith('Bearer ')) return null;
  const token = auth.slice(7).trim();
  return SESSION_TOKEN_RE.test(token) ? token : null;
}

function extractClientId(req: express.Request): string | null {
  const headerVal = req.headers['x-client-id'];
  const raw =
    typeof headerVal === 'string'
      ? headerVal.trim()
      : typeof (req.body as { clientId?: unknown } | undefined)?.clientId === 'string'
        ? ((req.body as { clientId: string }).clientId).trim()
        : '';
  return CLIENT_ID_RE.test(raw) ? raw : null;
}

function safeTokenEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
}

function getReqEngine(req: AuthenticatedRequest): MigPyEngine {
  if (!req.migSession) {
    throw new Error('Sesi isolasi tidak valid.');
  }
  return req.migSession.engine;
}

async function startServer(): Promise<void> {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1);
  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    next();
  });
  app.use(express.json());
  app.use((err: unknown, req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (err && typeof err === 'object' && 'type' in err && (err as { type?: string }).type === 'entity.parse.failed') {
      if (req.path.startsWith('/api')) {
        res.status(400).json({ ok: false, error: 'Payload JSON tidak valid.' });
        return;
      }
    }
    next(err);
  });

  app.use('/api', (req, res, next) => {
    const reqOrigin = req.headers.origin;
    if (typeof reqOrigin === 'string' && reqOrigin.length > 0) {
      const fwdHost = req.headers['x-forwarded-host'];
      const reqHost = (
        typeof fwdHost === 'string' && fwdHost.trim()
          ? fwdHost.split(',')[0].trim()
          : typeof req.headers.host === 'string'
            ? req.headers.host.trim()
            : ''
      ).toLowerCase();
      let isSameHostOrigin = false;
      if (reqHost) {
        try {
          isSameHostOrigin = new URL(reqOrigin).host.toLowerCase() === reqHost;
        } catch {
          isSameHostOrigin = false;
        }
      }
      res.setHeader('Access-Control-Allow-Origin', reqOrigin);
      if (isSameHostOrigin) {
        res.setHeader('Access-Control-Allow-Credentials', 'true');
      }
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PATCH, DELETE, OPTIONS');
      res.setHeader(
        'Access-Control-Allow-Headers',
        'Content-Type, Authorization, X-Client-Id, X-Access-Token, X-Device-Id, X-Requested-With'
      );
      res.setHeader('Access-Control-Max-Age', '600');
      if (req.headers['access-control-request-private-network'] === 'true') {
        res.setHeader('Access-Control-Allow-Private-Network', 'true');
      }
      res.setHeader('Vary', 'Origin, Authorization, X-Client-Id, Cookie');
    } else {
      res.setHeader('Vary', 'Authorization, X-Client-Id, Cookie');
    }
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');
    if (req.method === 'OPTIONS') {
      res.status(204).end();
      return;
    }
    next();
  });

  const sessions = new Map<string, ClientSession>();
  const defaultEnginePreview = new MigPyEngine();
  const defaultEndpointInfo = (() => {
    const snap = defaultEnginePreview.getSnapshot();
    void defaultEnginePreview.destroy();
    return {
      restBaseUrl: snap.config.restBaseUrl,
      udpHost: snap.config.udpHost,
      udpPort: snap.config.udpPort,
    };
  })();

  const clearBurstThrottle = (session: ClientSession): void => {
    session.pendingBurstSnapshot = null;
    if (session.burstThrottleTimer) {
      clearTimeout(session.burstThrottleTimer);
      session.burstThrottleTimer = null;
    }
  };

  const clearBackpressure = (session: ClientSession): void => {
    session.pendingBackpressureSnapshot = null;
    session.backpressureRetries = 0;
    if (session.backpressureTimer) {
      clearTimeout(session.backpressureTimer);
      session.backpressureTimer = null;
    }
    clearBurstThrottle(session);
  };

  const destroySession = async (sessionId: string): Promise<void> => {
    const session = sessions.get(sessionId);
    if (!session || session.destroyed) return;
    session.destroyed = true;
    sessions.delete(sessionId);
    if (session.cleanCloseTimer) {
      clearTimeout(session.cleanCloseTimer);
      session.cleanCloseTimer = null;
    }
    clearBackpressure(session);
    session.unsubscribe();
    const ws = session.activeWs;
    session.activeWs = null;
    if (ws) {
      try {
        ws.close(4001, 'Session closed');
      } catch {
        // ignore
      }
    }
    await session.engine.destroy();
  };

  const evictOldestDisconnectedIfNeeded = async (): Promise<boolean> => {
    if (sessions.size < MAX_SESSIONS) return true;
    const disconnected = Array.from(sessions.values())
      .filter((s) => s.activeWs === null && !s.destroyed)
      .sort((a, b) => (a.disconnectedAt ?? a.lastActivityAt) - (b.disconnectedAt ?? b.lastActivityAt));
    for (const candidate of disconnected) {
      await destroySession(candidate.id);
      if (sessions.size < MAX_SESSIONS) return true;
    }
    return sessions.size < MAX_SESSIONS;
  };

  const createSession = async (
    clientId: string,
    accessToken: string,
    accessDeviceId: string
  ): Promise<ClientSession> => {
    const hasCapacity = await evictOldestDisconnectedIfNeeded();
    if (!hasCapacity) {
      throw new Error('Server sibuk: batas sesi isolasi aktif tercapai.');
    }
    const id = crypto.randomBytes(32).toString('hex');
    const engine = new MigPyEngine();
    const now = Date.now();
    const session: ClientSession = {
      id,
      clientId,
      engine,
      activeWs: null,
      cleanCloseTimer: null,
      backpressureTimer: null,
      pendingBackpressureSnapshot: null,
      backpressureRetries: 0,
      flushSnapshot: () => {},
      unsubscribe: () => {},
      createdAt: now,
      lastActivityAt: now,
      disconnectedAt: now,
      destroyed: false,
      unlockedGuardFlood: false,
      accessToken,
      accessDeviceId,
      lastSentInstanceId: '',
      lastSentSnapshotSeq: 0,
      lastSentFieldJson: null,
      lastWsSentAtMs: 0,
      burstThrottleTimer: null,
      pendingBurstSnapshot: null,
    };
    const sendFullWsSnapshot = (client: WebSocket, snapshot: unknown) => {
      if (session.destroyed || client.readyState !== WebSocket.OPEN) return;
      const snapObj = snapshot as Record<string, unknown>;
      const nextFieldJson: Record<string, string> = {};
      for (const key of Object.keys(snapObj)) {
        if (key === 'engineInstanceId' || key === 'snapshotSeq' || key === 'serverTimeMs') continue;
        nextFieldJson[key] = JSON.stringify(snapObj[key]) ?? 'undefined';
      }
      try {
        client.send(JSON.stringify({ type: 'snapshot', data: snapshot }));
        session.lastSentInstanceId = typeof snapObj.engineInstanceId === 'string' ? snapObj.engineInstanceId : '';
        session.lastSentSnapshotSeq = typeof snapObj.snapshotSeq === 'number' ? snapObj.snapshotSeq : 0;
        session.lastSentFieldJson = nextFieldJson;
        session.lastWsSentAtMs = Date.now();
      } catch {
        // ignore send errors
      }
    };
    const sendWsSnapshot = (snapshot: unknown) => {
      const client = session.activeWs;
      if (session.destroyed || !client || client.readyState !== WebSocket.OPEN) {
        clearBackpressure(session);
        return;
      }
      if (!snapshot || typeof snapshot !== 'object') {
        return;
      }
      const snapObj = snapshot as Record<string, unknown>;
      const vkRun = snapObj.voteKickRun as { running?: boolean } | undefined;
      const isKickRunning = Boolean(vkRun?.running);
      if (isKickRunning && session.lastWsSentAtMs > 0) {
        const elapsed = Date.now() - session.lastWsSentAtMs;
        if (elapsed < WS_KICK_BURST_THROTTLE_MS) {
          session.pendingBurstSnapshot = snapshot;
          if (!session.burstThrottleTimer) {
            session.burstThrottleTimer = setTimeout(() => {
              session.burstThrottleTimer = null;
              const pending = session.pendingBurstSnapshot;
              session.pendingBurstSnapshot = null;
              if (pending !== null) {
                sendWsSnapshot(pending);
              }
            }, WS_KICK_BURST_THROTTLE_MS - elapsed);
          }
          return;
        }
      }
      clearBurstThrottle(session);

      if (client.bufferedAmount > WS_BACKPRESSURE_HIGH_WATER_BYTES) {
        session.pendingBackpressureSnapshot = snapshot;
        if (session.backpressureRetries >= WS_BACKPRESSURE_MAX_RETRIES) {
          clearBackpressure(session);
          try {
            client.terminate();
          } catch {
            // ignore
          }
          return;
        }
        if (!session.backpressureTimer) {
          const delayMs = Math.min(
            WS_BACKPRESSURE_MAX_DELAY_MS,
            WS_BACKPRESSURE_BASE_DELAY_MS * Math.pow(2, Math.min(session.backpressureRetries, 4))
          );
          session.backpressureRetries += 1;
          session.backpressureTimer = setTimeout(() => {
            session.backpressureTimer = null;
            const pending = session.pendingBackpressureSnapshot;
            session.pendingBackpressureSnapshot = null;
            if (pending !== null) {
              sendWsSnapshot(pending);
            }
          }, delayMs);
        }
        return;
      }
      clearBackpressure(session);
      const instId = typeof snapObj.engineInstanceId === 'string' ? snapObj.engineInstanceId : '';
      const snapSeq = typeof snapObj.snapshotSeq === 'number' ? snapObj.snapshotSeq : 0;
      const serverTimeMs = typeof snapObj.serverTimeMs === 'number' ? snapObj.serverTimeMs : Date.now();
      const prevMap = session.lastSentFieldJson;
      if (!prevMap || !instId || session.lastSentInstanceId !== instId) {
        sendFullWsSnapshot(client, snapshot);
        return;
      }
      const nextFieldJson: Record<string, string> = {};
      const patchPairs: string[] = [];
      let changedCount = 0;
      for (const key of Object.keys(snapObj)) {
        if (key === 'engineInstanceId' || key === 'snapshotSeq' || key === 'serverTimeMs') continue;
        const rawEncoded = JSON.stringify(snapObj[key]);
        const encoded = rawEncoded ?? 'undefined';
        nextFieldJson[key] = encoded;
        if (prevMap[key] !== encoded) {
          changedCount += 1;
          if (rawEncoded !== undefined) {
            patchPairs.push(`${JSON.stringify(key)}:${rawEncoded}`);
          }
        }
      }
      if (changedCount === 0) {
        return;
      }
      if (patchPairs.length === 0) {
        session.lastSentFieldJson = nextFieldJson;
        return;
      }
      try {
        client.send(
          `{"type":"snapshot_delta","engineInstanceId":${JSON.stringify(instId)},"snapshotSeq":${snapSeq},"prevSeq":${session.lastSentSnapshotSeq},"serverTimeMs":${serverTimeMs},"patch":{${patchPairs.join(',')}}}`
        );
        session.lastSentSnapshotSeq = snapSeq;
        session.lastSentFieldJson = nextFieldJson;
        session.lastWsSentAtMs = Date.now();
      } catch {
        // ignore send errors
      }
    };
    session.flushSnapshot = sendWsSnapshot;
    session.unsubscribe = engine.subscribe((snapshot) => {
      sendWsSnapshot(snapshot);
    });
    sessions.set(id, session);
    return session;
  };

  app.get('/api/health', (_req, res) => {
    res.json({
      ok: true,
      restBaseUrl: defaultEndpointInfo.restBaseUrl,
      udpHost: defaultEndpointInfo.udpHost,
      udpPort: defaultEndpointInfo.udpPort,
    });
  });

  mountAccessControlRoutes(app);

  app.post('/api/session', async (req, res) => {
    try {
      const accessCheck = validateAccessRequest(req);
      if (!accessCheck.ok) {
        res.status(accessCheck.status).json({
          ok: false,
          code: accessCheck.code,
          error: accessCheck.error,
          deviceId: accessCheck.deviceId,
        });
        return;
      }
      const clientId = extractClientId(req);
      if (!clientId) {
        res.status(400).json({ ok: false, error: 'Identitas isolasi klien tidak valid.' });
        return;
      }
      const existingToken = extractBearerToken(req);
      const existing = existingToken ? sessions.get(existingToken) : undefined;
      if (
        existing &&
        !existing.destroyed &&
        safeTokenEqual(existing.clientId, clientId) &&
        safeTokenEqual(existing.accessToken, accessCheck.token)
      ) {
        if (existing.cleanCloseTimer) {
          clearTimeout(existing.cleanCloseTimer);
          existing.cleanCloseTimer = null;
        }
        existing.lastActivityAt = Date.now();
        res.json({
          ok: true,
          sessionToken: existing.id,
          featureUnlocked: existing.unlockedGuardFlood,
          snapshot: existing.engine.getSnapshot(),
        });
        return;
      }
      const session = await createSession(clientId, accessCheck.token, accessCheck.deviceId);
      res.json({
        ok: true,
        sessionToken: session.id,
        featureUnlocked: session.unlockedGuardFlood,
        snapshot: session.engine.getSnapshot(),
      });
    } catch (err) {
      res.status(503).json({ ok: false, error: (err as Error).message });
    }
  });

  const requireSession: express.RequestHandler = (
    req: AuthenticatedRequest,
    res: express.Response,
    next: express.NextFunction
  ) => {
    const token = extractBearerToken(req);
    const clientId = extractClientId(req);
    const session = token ? sessions.get(token) : undefined;
    if (!session || session.destroyed || !clientId || !safeTokenEqual(session.clientId, clientId)) {
      res.status(401).json({
        ok: false,
        code: 'SESSION_EXPIRED',
        error: 'Sesi isolasi tidak valid atau telah berakhir.',
      });
      return;
    }
    const accessCheck = validateAccessRequest(req);
    if (!accessCheck.ok || !safeTokenEqual(session.accessToken, accessCheck.token)) {
      void destroySession(session.id);
      res.status(accessCheck.ok ? 401 : accessCheck.status).json({
        ok: false,
        code: accessCheck.ok ? 'ACCESS_REVOKED' : accessCheck.code,
        error: accessCheck.ok ? 'Akses perangkat telah dicabut.' : accessCheck.error,
        deviceId: accessCheck.ok ? session.accessDeviceId : accessCheck.deviceId,
      });
      return;
    }
    session.lastActivityAt = Date.now();
    req.migSession = session;
    next();
  };

  app.use('/api', requireSession);

  const isDirectLoopbackRequest = (req: express.Request): boolean => {
    const fwd = req.headers['x-forwarded-for'];
    if (typeof fwd === 'string' && fwd.trim().length > 0) return false;
    const remote = (req.socket?.remoteAddress || '').trim();
    if (remote !== '127.0.0.1' && remote !== '::1' && remote !== '::ffff:127.0.0.1') {
      return false;
    }
    const host = (req.headers.host || '').toLowerCase();
    const hostname = host.startsWith('[')
      ? host.slice(0, host.indexOf(']') + 1)
      : host.split(':')[0];
    return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]';
  };

  const requireFloodUnlock: express.RequestHandler = (
    req: AuthenticatedRequest,
    res: express.Response,
    next: express.NextFunction
  ) => {
    if (req.migSession?.unlockedGuardFlood || isDirectLoopbackRequest(req)) {
      next();
      return;
    }
    res.status(403).json({
      ok: false,
      code: 'PIN_REQUIRED',
      error: 'Masukkan PIN terlebih dahulu untuk membuka tab FLOOD / GUARD.',
    });
  };

  const requireGuardFloodUnlock: express.RequestHandler = (
    req: AuthenticatedRequest,
    res: express.Response,
    next: express.NextFunction
  ) => {
    if (!req.migSession?.unlockedGuardFlood) {
      res.status(403).json({
        ok: false,
        code: 'PIN_REQUIRED',
        error: 'Masukkan PIN terlebih dahulu untuk membuka tab FLOOD / GUARD.',
      });
      return;
    }
    next();
  };

  app.get('/api/lock/status', (req: AuthenticatedRequest, res) => {
    res.json({
      ok: true,
      unlocked: Boolean(req.migSession?.unlockedGuardFlood),
    });
  });

  app.post('/api/lock/unlock', (req: AuthenticatedRequest, res) => {
    const session = req.migSession;
    if (!session) {
      res.status(401).json({ ok: false, code: 'SESSION_EXPIRED', error: 'Sesi tidak valid.' });
      return;
    }
    const rawPin = typeof (req.body as { pin?: unknown } | undefined)?.pin === 'string'
      ? (req.body as { pin: string }).pin.trim()
      : '';
    if (!rawPin || !safeTokenEqual(rawPin, FEATURE_LOCK_PIN)) {
      res.status(403).json({
        ok: false,
        code: 'INVALID_PIN',
        error: 'PIN salah. Tab FLOOD dan GUARD tetap terkunci.',
      });
      return;
    }
    session.unlockedGuardFlood = true;
    res.json({ ok: true, unlocked: true });
  });

  app.post('/api/lock/lock', (req: AuthenticatedRequest, res) => {
    const session = req.migSession;
    if (session) {
      session.unlockedGuardFlood = false;
    }
    res.json({ ok: true, unlocked: false });
  });

  app.use('/api/flood', requireFloodUnlock);
  app.use('/api/guard', requireGuardFloodUnlock);

  app.post('/api/session/close', async (req: AuthenticatedRequest, res) => {
    const session = req.migSession;
    if (session) {
      await destroySession(session.id);
    }
    res.json({ ok: true });
  });

  app.get('/api/state', (req: AuthenticatedRequest, res) => {
    const engine = getReqEngine(req);
    const full = req.query.full === '1';
    res.json({
      ok: true,
      snapshot: engine.getSnapshot(full ? { includeLogs: true, includeRoomEvents: true } : undefined),
    });
  });

  app.post('/api/config', (req: AuthenticatedRequest, res) => {
    try {
      const engine = getReqEngine(req);
      const config = engine.updateConfig((req.body ?? {}) as Partial<MigPyEndpointConfig>);
      res.json({ ok: true, config, snapshot: engine.getSnapshot() });
    } catch (err) {
      res.status(400).json({ ok: false, error: (err as Error).message });
    }
  });

  app.post('/api/accounts/login', async (req: AuthenticatedRequest, res) => {
    try {
      const engine = getReqEngine(req);
      const { username, password, invisible, slotIndex, connectUdp } = (req.body ?? {}) as {
        username?: string;
        password?: string;
        invisible?: boolean;
        slotIndex?: number | null;
        connectUdp?: boolean;
      };
      const account = await engine.loginAccount({
        username: username ?? '',
        password: password ?? '',
        invisible: Boolean(invisible),
        slotIndex,
        connectUdp,
      });
      res.json({ ok: true, account, snapshot: engine.getSnapshot() });
    } catch (err) {
      res.status(400).json({ ok: false, error: (err as Error).message });
    }
  });

  app.post('/api/accounts/login-batch', async (req: AuthenticatedRequest, res) => {
    try {
      const engine = getReqEngine(req);
      const { slots, slotMode } = (req.body ?? {}) as {
        slots?: Array<{ slotIndex: number; username: string; password: string; invisible?: boolean }>;
        slotMode?: string;
      };
      const allowExtraSlots = String(slotMode ?? '').toLowerCase() === 'flood';
      const result = await engine.loginSlotsBatch(
        Array.isArray(slots) ? slots : [],
        { maxSlots: allowExtraSlots ? null : 10 }
      );
      res.json({ ok: true, ...result, snapshot: engine.getSnapshot() });
    } catch (err) {
      res.status(400).json({ ok: false, error: (err as Error).message });
    }
  });

  app.post('/api/accounts/:id/refresh', async (req: AuthenticatedRequest, res) => {
    try {
      const engine = getReqEngine(req);
      await engine.refreshAccountToken(String(req.params.id ?? ''));
      res.json({ ok: true, snapshot: engine.getSnapshot() });
    } catch (err) {
      res.status(400).json({ ok: false, error: (err as Error).message });
    }
  });

  app.post('/api/accounts/:id/reconnect', (req: AuthenticatedRequest, res) => {
    try {
      const engine = getReqEngine(req);
      engine.reconnectAccountUdp(String(req.params.id ?? ''));
      res.json({ ok: true, snapshot: engine.getSnapshot() });
    } catch (err) {
      res.status(400).json({ ok: false, error: (err as Error).message });
    }
  });

  app.post('/api/accounts/:id/logout', (req: AuthenticatedRequest, res) => {
    const engine = getReqEngine(req);
    engine.logoutAccount(String(req.params.id ?? ''));
    res.json({ ok: true, snapshot: engine.getSnapshot() });
  });

  app.delete('/api/accounts/:id', (req: AuthenticatedRequest, res) => {
    const engine = getReqEngine(req);
    engine.removeAccount(String(req.params.id ?? ''));
    res.json({ ok: true, snapshot: engine.getSnapshot() });
  });

  app.post('/api/accounts/ping', (req: AuthenticatedRequest, res) => {
    try {
      const engine = getReqEngine(req);
      const { accountId } = (req.body ?? {}) as { accountId?: string };
      const count = engine.sendManualPing(accountId);
      res.json({ ok: true, count, snapshot: engine.getSnapshot() });
    } catch (err) {
      res.status(400).json({ ok: false, error: (err as Error).message });
    }
  });

  app.post('/api/accounts/disconnect-all', async (req: AuthenticatedRequest, res) => {
    try {
      const engine = getReqEngine(req);
      const { roomId } = (req.body ?? {}) as { roomId?: string };
      await engine.disconnectAll(roomId);
      res.json({ ok: true, snapshot: engine.getSnapshot() });
    } catch (err) {
      res.status(500).json({ ok: false, error: (err as Error).message });
    }
  });

  app.post('/api/rooms/users', async (req: AuthenticatedRequest, res) => {
    try {
      const engine = getReqEngine(req);
      const { roomId } = (req.body ?? {}) as { roomId?: string };
      const room = await engine.fetchRoomUsers(roomId ?? '', { skipEmit: true });
      res.json({ ok: true, room, snapshot: engine.getSnapshot() });
    } catch (err) {
      res.status(400).json({ ok: false, error: (err as Error).message });
    }
  });

  app.post('/api/rooms/join', async (req: AuthenticatedRequest, res) => {
    try {
      const engine = getReqEngine(req);
      const { roomId, accountId, config } = (req.body ?? {}) as {
        roomId?: string;
        accountId?: string;
        config?: Partial<VoteKickConfig>;
      };
      if (!accountId || accountId === 'ALL') {
        const result = await engine.joinRoomAll(roomId ?? '', config);
        res.json({ ok: true, ...result, snapshot: engine.getSnapshot() });
      } else {
        engine.joinRoom(roomId ?? '', accountId);
        res.json({ ok: true, snapshot: engine.getSnapshot() });
      }
    } catch (err) {
      res.status(400).json({ ok: false, error: (err as Error).message });
    }
  });

  app.post('/api/rooms/leave', async (req: AuthenticatedRequest, res) => {
    try {
      const engine = getReqEngine(req);
      const { roomId, accountId } = (req.body ?? {}) as {
        roomId?: string;
        accountId?: string;
      };
      if (!accountId || accountId === 'ALL') {
        const result = await engine.leaveRoomAll(roomId ?? '');
        res.json({ ok: true, ...result, snapshot: engine.getSnapshot() });
      } else {
        engine.leaveRoom(roomId ?? '', accountId);
        res.json({ ok: true, snapshot: engine.getSnapshot() });
      }
    } catch (err) {
      res.status(400).json({ ok: false, error: (err as Error).message });
    }
  });

  app.post('/api/rooms/message', async (req: AuthenticatedRequest, res) => {
    try {
      const engine = getReqEngine(req);
      const { accountId, roomId, content } = (req.body ?? {}) as {
        accountId?: string;
        roomId?: string;
        content?: string;
      };
      if (!accountId) throw new Error('Pilih akun pengirim.');
      const result =
        accountId === 'ALL'
          ? await engine.sendRoomMessageAll({
              roomId: roomId ?? '',
              content: content ?? '',
            })
          : engine.sendRoomMessage({
              accountId,
              roomId: roomId ?? '',
              content: content ?? '',
            });
      res.json({ ok: true, ...result, snapshot: engine.getSnapshot() });
    } catch (err) {
      res.status(400).json({ ok: false, error: (err as Error).message });
    }
  });

  app.post('/api/rooms/slash', (req: AuthenticatedRequest, res) => {
    try {
      const engine = getReqEngine(req);
      const { accountId, roomId, command, args, target } = (req.body ?? {}) as {
        accountId?: string;
        roomId?: string;
        command?: string;
        args?: string;
        target?: string;
      };
      if (!accountId) throw new Error('Pilih akun pengirim.');
      engine.sendSlashCommand({
        accountId,
        roomId: roomId ?? '',
        command: command ?? '',
        args: args ?? '',
        target,
      });
      res.json({ ok: true, snapshot: engine.getSnapshot() });
    } catch (err) {
      res.status(400).json({ ok: false, error: (err as Error).message });
    }
  });

  const maybeSnapshot = (req: AuthenticatedRequest, engine: MigPyEngine) => {
    const ws = req.migSession?.activeWs;
    if (ws && ws.readyState === WebSocket.OPEN) {
      return undefined;
    }
    return engine.getSnapshot();
  };

  app.post('/api/rooms/events/clear', (req: AuthenticatedRequest, res) => {
    const engine = getReqEngine(req);
    engine.clearRoomEvents();
    res.json({ ok: true, snapshot: maybeSnapshot(req, engine) });
  });

  app.post('/api/votekick/config', (req: AuthenticatedRequest, res) => {
    try {
      const engine = getReqEngine(req);
      const voteKickConfig = engine.updateVoteKickConfig((req.body ?? {}) as Partial<VoteKickConfig>);
      res.json({ ok: true, voteKickConfig, snapshot: maybeSnapshot(req, engine) });
    } catch (err) {
      res.status(400).json({ ok: false, error: (err as Error).message });
    }
  });

  app.post('/api/votekick/run', async (req: AuthenticatedRequest, res) => {
    try {
      const engine = getReqEngine(req);
      const result = await engine.runVoteKick((req.body ?? {}) as Partial<VoteKickConfig>, {
        skipStartDelay: true,
      });
      res.json({ ok: true, ...result, snapshot: maybeSnapshot(req, engine) });
    } catch (err) {
      res.status(400).json({ ok: false, error: (err as Error).message });
    }
  });

  app.post('/api/votekick/stop', (req: AuthenticatedRequest, res) => {
    const engine = getReqEngine(req);
    engine.stopVoteKick();
    res.json({ ok: true, snapshot: maybeSnapshot(req, engine) });
  });

  app.post('/api/votekick/suicide', async (req: AuthenticatedRequest, res) => {
    try {
      const engine = getReqEngine(req);
      const result = await engine.runSuicideVote(
        (req.body ?? {}) as { roomId?: string; count?: number }
      );
      res.json({ ok: true, ...result, snapshot: maybeSnapshot(req, engine) });
    } catch (err) {
      res.status(400).json({ ok: false, error: (err as Error).message });
    }
  });

  app.post('/api/votekick/timer/reset', (req: AuthenticatedRequest, res) => {
    const engine = getReqEngine(req);
    const voteTimer = engine.resetServerVoteTimer();
    res.json({ ok: true, voteTimer, snapshot: maybeSnapshot(req, engine) });
  });

  app.post('/api/votekick/kicked/clear', (req: AuthenticatedRequest, res) => {
    const engine = getReqEngine(req);
    const { username } = (req.body ?? {}) as { username?: string };
    const kickedTargets = engine.clearKickedTargets(username);
    res.json({ ok: true, kickedTargets, snapshot: maybeSnapshot(req, engine) });
  });

  app.post('/api/votekick/kicked/mark', (req: AuthenticatedRequest, res) => {
    const engine = getReqEngine(req);
    const { username, roomId } = (req.body ?? {}) as { username?: string; roomId?: string };
    if (!username || !username.trim()) {
      res.status(400).json({ ok: false, error: 'Username target wajib diisi.' });
      return;
    }
    engine.markTargetKicked(username, roomId);
    res.json({ ok: true, snapshot: maybeSnapshot(req, engine) });
  });

  app.post('/api/flood/run', (req: AuthenticatedRequest, res) => {
    try {
      const engine = getReqEngine(req);
      const {
        roomId,
        mode,
        messages,
        delayMs,
        delayFloodMs,
        delayFastrollMs,
        delayRollfloodMs,
      } = (req.body ?? {}) as {
        roomId?: string;
        mode?: FloodMode;
        messages?: string[];
        delayMs?: number;
        delayFloodMs?: number;
        delayFastrollMs?: number;
        delayRollfloodMs?: number;
      };
      const floodRun = engine.startFlood({
        roomId: roomId ?? '',
        mode: mode ?? 'flood',
        messages: Array.isArray(messages) ? messages : [],
        delayMs,
        delayFloodMs,
        delayFastrollMs,
        delayRollfloodMs,
      });
      res.json({ ok: true, floodRun, snapshot: maybeSnapshot(req, engine) });
    } catch (err) {
      res.status(400).json({ ok: false, error: (err as Error).message });
    }
  });

  app.post('/api/flood/stop', (req: AuthenticatedRequest, res) => {
    const engine = getReqEngine(req);
    const floodRun = engine.stopFlood();
    res.json({ ok: true, floodRun, snapshot: maybeSnapshot(req, engine) });
  });

  app.post('/api/guard/login', async (req: AuthenticatedRequest, res) => {
    try {
      const engine = getReqEngine(req);
      const { username, password } = (req.body ?? {}) as { username?: string; password?: string };
      const guard = await engine.loginGuard(username ?? '', password ?? '');
      res.json({ ok: true, guard, snapshot: engine.getSnapshot() });
    } catch (err) {
      res.status(400).json({ ok: false, error: (err as Error).message });
    }
  });

  app.post('/api/guard/logout', async (req: AuthenticatedRequest, res) => {
    const engine = getReqEngine(req);
    const guard = await engine.logoutGuard();
    res.json({ ok: true, guard, snapshot: engine.getSnapshot() });
  });

  app.post('/api/guard/enter', async (req: AuthenticatedRequest, res) => {
    try {
      const engine = getReqEngine(req);
      const { roomId } = (req.body ?? {}) as { roomId?: string };
      const guard = await engine.enterGuardRoom(roomId ?? '');
      res.json({ ok: true, guard, snapshot: engine.getSnapshot() });
    } catch (err) {
      res.status(400).json({ ok: false, error: (err as Error).message });
    }
  });

  app.post('/api/guard/leave', (req: AuthenticatedRequest, res) => {
    try {
      const engine = getReqEngine(req);
      const { roomId } = (req.body ?? {}) as { roomId?: string };
      const guard = engine.leaveGuardRoom(roomId);
      res.json({ ok: true, guard, snapshot: engine.getSnapshot() });
    } catch (err) {
      res.status(400).json({ ok: false, error: (err as Error).message });
    }
  });

  app.post('/api/guard/users', async (req: AuthenticatedRequest, res) => {
    try {
      const engine = getReqEngine(req);
      const { roomId } = (req.body ?? {}) as { roomId?: string };
      const guard = await engine.fetchGuardRoomUsers(roomId, { skipEmit: true });
      res.json({ ok: true, guard, snapshot: engine.getSnapshot() });
    } catch (err) {
      res.status(400).json({ ok: false, error: (err as Error).message });
    }
  });

  app.post('/api/guard/lists', (req: AuthenticatedRequest, res) => {
    try {
      const engine = getReqEngine(req);
      const { roomId, kickDelayMs, targets, filters, autoKickOnEnter } = (req.body ?? {}) as {
        roomId?: string;
        kickDelayMs?: number;
        targets?: string[];
        filters?: string[];
        autoKickOnEnter?: boolean;
      };
      const guard = engine.updateGuardLists({
        roomId,
        kickDelayMs,
        targets,
        filters,
        autoKickOnEnter,
      });
      res.json({ ok: true, guard, snapshot: engine.getSnapshot() });
    } catch (err) {
      res.status(400).json({ ok: false, error: (err as Error).message });
    }
  });

  app.post('/api/guard/kick', async (req: AuthenticatedRequest, res) => {
    try {
      const engine = getReqEngine(req);
      const { roomId } = (req.body ?? {}) as { roomId?: string };
      const guard = await engine.kickGuardTargets(roomId, true);
      res.json({ ok: true, guard, snapshot: engine.getSnapshot() });
    } catch (err) {
      res.status(400).json({ ok: false, error: (err as Error).message });
    }
  });

  app.post('/api/guard/ban', (req: AuthenticatedRequest, res) => {
    try {
      const engine = getReqEngine(req);
      const { action, roomId, usernames, delayMs } = (req.body ?? {}) as {
        action?: 'ban' | 'unban';
        roomId?: string;
        usernames?: string[];
        delayMs?: number;
      };
      const guard = engine.startGuardBanBatch({
        action: action === 'unban' ? 'unban' : 'ban',
        roomId,
        usernames: Array.isArray(usernames) ? usernames : [],
        delayMs,
      });
      res.json({ ok: true, guard, snapshot: engine.getSnapshot() });
    } catch (err) {
      res.status(400).json({ ok: false, error: (err as Error).message });
    }
  });

  app.post('/api/guard/ban/stop', (req: AuthenticatedRequest, res) => {
    const engine = getReqEngine(req);
    const guard = engine.stopGuardBanBatch();
    res.json({ ok: true, guard, snapshot: engine.getSnapshot() });
  });

  app.post('/api/bank/login', async (req: AuthenticatedRequest, res) => {
    try {
      const engine = getReqEngine(req);
      const { username, password } = (req.body ?? {}) as { username?: string; password?: string };
      const bank = await engine.loginBank(username ?? '', password ?? '');
      res.json({ ok: true, bank, snapshot: engine.getSnapshot() });
    } catch (err) {
      res.status(400).json({ ok: false, error: (err as Error).message });
    }
  });

  app.post('/api/bank/logout', (req: AuthenticatedRequest, res) => {
    const engine = getReqEngine(req);
    const bank = engine.logoutBank();
    res.json({ ok: true, bank, snapshot: engine.getSnapshot() });
  });

  app.post('/api/bank/pin', async (req: AuthenticatedRequest, res) => {
    try {
      const engine = getReqEngine(req);
      const { target, password, newPin } = (req.body ?? {}) as {
        target?: string;
        password?: string;
        newPin?: string;
      };
      const normalizedTarget = (target ?? '').trim().toLowerCase();
      if (!normalizedTarget || normalizedTarget === 'all' || normalizedTarget === 'all_multi') {
        const result = await engine.setTransferPinAllMulti({
          password: password ?? '',
          newPin: newPin ?? '',
        });
        res.json({ ok: true, result, snapshot: engine.getSnapshot() });
        return;
      }
      await engine.setTransferPin({
        target: target ?? '',
        password: password ?? '',
        newPin: newPin ?? '',
      });
      res.json({ ok: true, snapshot: engine.getSnapshot() });
    } catch (err) {
      res.status(400).json({ ok: false, error: (err as Error).message });
    }
  });

  app.post('/api/bank/flat', async (req: AuthenticatedRequest, res) => {
    try {
      const engine = getReqEngine(req);
      const { pin, targetAmount, slotUsernames, bankUsername, bankPassword } = (req.body ?? {}) as {
        pin?: string;
        targetAmount?: number;
        slotUsernames?: Array<{ slotIndex: number; username: string }>;
        bankUsername?: string;
        bankPassword?: string;
      };
      const flatRun = await engine.runFlatTransfer({
        pin: pin ?? '',
        targetAmount: Number(targetAmount ?? 3),
        slotUsernames: Array.isArray(slotUsernames) ? slotUsernames : [],
        bankUsername,
        bankPassword,
      });
      res.json({ ok: true, flatRun, snapshot: engine.getSnapshot() });
    } catch (err) {
      res.status(400).json({ ok: false, error: (err as Error).message });
    }
  });

  app.post('/api/bank/even-out', async (req: AuthenticatedRequest, res) => {
    try {
      const engine = getReqEngine(req);
      const { pin } = (req.body ?? {}) as { pin?: string };
      const flatRun = await engine.runEvenOutBalanceTroop({ pin: pin ?? '' });
      res.json({ ok: true, flatRun, snapshot: engine.getSnapshot() });
    } catch (err) {
      res.status(400).json({ ok: false, error: (err as Error).message });
    }
  });

  app.post('/api/raw', (req: AuthenticatedRequest, res) => {
    try {
      const engine = getReqEngine(req);
      const { accountId, payload } = (req.body ?? {}) as {
        accountId?: string;
        payload?: Record<string, unknown>;
      };
      if (!accountId) throw new Error('Pilih akun aktif terlebih dahulu.');
      if (!payload || typeof payload !== 'object') throw new Error('Payload JSON tidak valid.');
      engine.sendRawAppFrame(accountId, payload);
      res.json({ ok: true, snapshot: engine.getSnapshot() });
    } catch (err) {
      res.status(400).json({ ok: false, error: (err as Error).message });
    }
  });

  app.post('/api/logs/clear', (req: AuthenticatedRequest, res) => {
    const engine = getReqEngine(req);
    engine.clearLogs();
    res.json({ ok: true, snapshot: maybeSnapshot(req, engine) });
  });

  app.use('/api', (_req, res) => {
    res.status(404).json({ ok: false, error: 'Endpoint API tidak ditemukan.' });
  });

  const server = http.createServer(app);
  const uiWss = new WebSocketServer({
    server,
    path: '/api/ws',
    perMessageDeflate: false,
    maxPayload: 256 * 1024,
  });

  const aliveMap = new WeakMap<WebSocket, boolean>();

  uiWss.on('connection', (ws) => {
    let boundSession: ClientSession | null = null;
    aliveMap.set(ws, true);

    const authTimeout = setTimeout(() => {
      if (!boundSession) {
        try {
          ws.send(
            JSON.stringify({
              type: 'auth_error',
              code: 'AUTH_TIMEOUT',
              error: 'Autentikasi WebSocket timeout.',
            })
          );
        } catch {
          // ignore
        }
        ws.close(4001, 'Auth timeout');
      }
    }, WS_AUTH_TIMEOUT_MS);

    ws.on('pong', () => {
      aliveMap.set(ws, true);
      if (boundSession && !boundSession.destroyed) {
        boundSession.lastActivityAt = Date.now();
      }
    });

    ws.on('message', (raw) => {
      try {
        const parsed = JSON.parse(raw.toString()) as {
          type?: string;
          token?: string;
          clientId?: string;
        };

        if (parsed.type === 'auth') {
          if (boundSession) {
            try {
              ws.close(4002, 'Session rebind forbidden');
            } catch {
              // ignore
            }
            return;
          }

          const token = typeof parsed.token === 'string' ? parsed.token.trim() : '';
          const clientId = typeof parsed.clientId === 'string' ? parsed.clientId.trim() : '';
          const session = SESSION_TOKEN_RE.test(token) ? sessions.get(token) : undefined;
          if (
            !session ||
            session.destroyed ||
            !CLIENT_ID_RE.test(clientId) ||
            !safeTokenEqual(session.clientId, clientId)
          ) {
            clearTimeout(authTimeout);
            if (ws.readyState === WebSocket.OPEN) {
              ws.send(
                JSON.stringify({
                  type: 'auth_error',
                  code: 'SESSION_EXPIRED',
                  error: 'Sesi isolasi tidak valid atau telah berakhir.',
                })
              );
              ws.close(4001, 'Session expired');
            }
            return;
          }

          clearTimeout(authTimeout);
          if (session.cleanCloseTimer) {
            clearTimeout(session.cleanCloseTimer);
            session.cleanCloseTimer = null;
          }

          const prevWs = session.activeWs;
          if (prevWs && prevWs !== ws) {
            clearBackpressure(session);
            session.activeWs = null;
            try {
              prevWs.close(4003, 'Superseded by new connection');
            } catch {
              // ignore
            }
          }

          boundSession = session;
          session.activeWs = ws;
          session.disconnectedAt = null;
          session.lastActivityAt = Date.now();
          clearBackpressure(session);

          if (ws.readyState === WebSocket.OPEN) {
            const snap = session.engine.getSnapshot();
            const snapObj = snap as unknown as Record<string, unknown>;
            const nextFieldJson: Record<string, string> = {};
            for (const key of Object.keys(snapObj)) {
              if (key === 'engineInstanceId' || key === 'snapshotSeq' || key === 'serverTimeMs') continue;
              nextFieldJson[key] = JSON.stringify(snapObj[key]) ?? 'undefined';
            }
            try {
              ws.send(JSON.stringify({ type: 'snapshot', data: snap }));
              session.lastSentInstanceId = typeof snapObj.engineInstanceId === 'string' ? snapObj.engineInstanceId : '';
              session.lastSentSnapshotSeq = typeof snapObj.snapshotSeq === 'number' ? snapObj.snapshotSeq : 0;
              session.lastSentFieldJson = nextFieldJson;
            } catch {
              // ignore send errors
            }
          }
          return;
        }

        if (parsed.type === 'request_snapshot') {
          if (!boundSession || boundSession.destroyed || boundSession.activeWs !== ws) return;
          if (ws.readyState === WebSocket.OPEN) {
            const snap = boundSession.engine.getSnapshot();
            if (ws.bufferedAmount > WS_BACKPRESSURE_CRITICAL_BYTES) {
              // Force full snapshot once buffer drains instead of piling onto a congested socket
              boundSession.lastSentInstanceId = '';
              boundSession.lastSentFieldJson = null;
              boundSession.flushSnapshot(snap);
              return;
            }
            clearBackpressure(boundSession);
            const snapObj = snap as unknown as Record<string, unknown>;
            const nextFieldJson: Record<string, string> = {};
            for (const key of Object.keys(snapObj)) {
              if (key === 'engineInstanceId' || key === 'snapshotSeq' || key === 'serverTimeMs') continue;
              nextFieldJson[key] = JSON.stringify(snapObj[key]) ?? 'undefined';
            }
            try {
              ws.send(JSON.stringify({ type: 'snapshot', data: snap }));
              boundSession.lastSentInstanceId = typeof snapObj.engineInstanceId === 'string' ? snapObj.engineInstanceId : '';
              boundSession.lastSentSnapshotSeq = typeof snapObj.snapshotSeq === 'number' ? snapObj.snapshotSeq : 0;
              boundSession.lastSentFieldJson = nextFieldJson;
            } catch {
              // ignore send errors
            }
          }
          return;
        }

        if (parsed.type === 'close_session') {
          if (!boundSession || boundSession.destroyed || boundSession.activeWs !== ws) return;
          const targetId = boundSession.id;
          boundSession = null;
          void destroySession(targetId);
          return;
        }

        if (parsed.type === 'ping') {
          if (!boundSession || boundSession.destroyed || boundSession.activeWs !== ws) return;
          const serverNow = Date.now();
          boundSession.lastActivityAt = serverNow;
          const pingSeq =
            typeof (parsed as { pingSeq?: unknown }).pingSeq === 'number' &&
            Number.isFinite((parsed as { pingSeq?: number }).pingSeq)
              ? (parsed as { pingSeq: number }).pingSeq
              : undefined;
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(
              JSON.stringify({
                type: 'pong',
                ts: serverNow,
                serverTimeMs: serverNow,
                pingSeq,
              })
            );
          }
        }
      } catch {
        // ignore malformed client messages
      }
    });

    const detach = (code?: number) => {
      clearTimeout(authTimeout);
      const session = boundSession;
      boundSession = null;
      if (!session) return;
      if (session.activeWs === ws) {
        clearBackpressure(session);
        session.activeWs = null;
        if (!session.destroyed) {
          session.disconnectedAt = Date.now();
          if (code === 1000 && !session.cleanCloseTimer) {
            session.cleanCloseTimer = setTimeout(() => {
              session.cleanCloseTimer = null;
              if (!session.destroyed && session.activeWs === null) {
                void destroySession(session.id);
              }
            }, CLEAN_CLOSE_GRACE_MS);
            session.cleanCloseTimer.unref();
          }
        }
      }
    };

    ws.on('close', (code) => detach(code));
    ws.on('error', () => detach());
  });

  const reaperTimer = setInterval(() => {
    for (const client of uiWss.clients) {
      if (aliveMap.get(client) === false) {
        client.terminate();
        continue;
      }
      aliveMap.set(client, false);
      try {
        client.ping();
      } catch {
        // ignore
      }
    }

    const now = Date.now();
    for (const session of sessions.values()) {
      if (session.destroyed) continue;
      if (!isAccessTokenStillValid(session.accessToken, session.accessDeviceId)) {
        void destroySession(session.id);
        continue;
      }
      if (
        session.activeWs &&
        session.activeWs.readyState !== WebSocket.OPEN &&
        session.activeWs.readyState !== WebSocket.CONNECTING
      ) {
        session.activeWs = null;
        session.disconnectedAt = session.disconnectedAt ?? now;
      }
      if (
        session.activeWs === null &&
        session.disconnectedAt !== null &&
        now - session.disconnectedAt >= DISCONNECTED_SESSION_TTL_MS
      ) {
        void destroySession(session.id);
        continue;
      }
      if (now - session.lastActivityAt >= IDLE_SESSION_TTL_MS) {
        const snap = session.engine.getSnapshot();
        if (
          !snap.voteKickRun.running &&
          !snap.flatRun.running &&
          !snap.floodRun.running &&
          !(snap.guard.loggedIn && snap.guard.phase === 'ready')
        ) {
          void destroySession(session.id);
        }
      }
    }
  }, REAPER_INTERVAL_MS);
  reaperTimer.unref();

  const isProd = process.env.NODE_ENV === 'production';
  if (!isProd) {
    let viteInstance: Awaited<ReturnType<(typeof import('vite'))['createServer']>> | null = null;
    const viteReadyPromise = (async () => {
      const { createServer: createViteServer } = await import('vite');
      const vite = await createViteServer({
        server: { middlewareMode: true, hmr: false, ws: false },
        appType: 'spa',
      });
      viteInstance = vite;
      return vite;
    })();

    viteReadyPromise.catch((err) => {
      console.error('Failed to initialize Vite middleware:', err);
    });

    app.get('/@vite/client', async (_req, res, next) => {
      try {
        const vite = viteInstance ?? (await viteReadyPromise);
        const transformed = await vite.transformRequest('/@vite/client');
        if (!transformed?.code) {
          next();
          return;
        }
        const patchedCode = transformed.code
          .replace(
            /transport\.connect\(createHMRHandler\(handleMessage\)\);?/,
            '/* HMR WebSocket disabled */'
          )
          .replace(
            /else throw new SendBeforeConnectError\("send was called before connect"\);/,
            'else return;'
          );
        res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
        res.setHeader('Cache-Control', 'no-cache');
        res.send(patchedCode);
      } catch {
        next();
      }
    });

    app.use(async (req, res, next) => {
      try {
        const vite = viteInstance ?? (await viteReadyPromise);
        vite.middlewares(req, res, next);
      } catch (err) {
        next(err);
      }
    });
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    if (fs.existsSync(distDir)) {
      app.use(express.static(distDir));
      app.get('*', (_req, res) => {
        res.sendFile(path.join(distDir, 'index.html'));
      });
    }
  }

  const shutdownAll = async () => {
    clearInterval(reaperTimer);
    destroyAccessTimers();
    await Promise.all(Array.from(sessions.keys()).map((id) => destroySession(id)));
  };

  process.once('SIGTERM', () => {
    void shutdownAll().finally(() => process.exit(0));
  });
  process.once('SIGINT', () => {
    void shutdownAll().finally(() => process.exit(0));
  });

  const portArgIdx = process.argv.indexOf('--port');
  const cliPort = portArgIdx !== -1 ? Number(process.argv[portArgIdx + 1]) : NaN;
  const port = Number.isFinite(cliPort) && cliPort > 0 ? cliPort : Number(process.env.PORT || 3000);
  const hostArgIdx = process.argv.indexOf('--host');
  const host =
    hostArgIdx !== -1 && process.argv[hostArgIdx + 1]
      ? process.argv[hostArgIdx + 1]
      : '0.0.0.0';

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.off('error', reject);
      console.log(`MigPy Client Console listening on http://${host}:${port}`);
      resolve();
    });
  });
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
