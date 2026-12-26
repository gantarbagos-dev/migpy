import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type express from 'express';

export type AccessDeviceStatus = 'pending' | 'approved' | 'blocked';
export type AccessDevicePlatform = 'android-apk' | 'web';
export type AccessDeviceLockMode = 'auto_first' | 'manual_approve' | 'off';

interface AccessUserRecord {
  username: string;
  passwordHash: string;
  enabled: boolean;
  bypassDeviceLock: boolean;
  createdAt: string;
  updatedAt: string;
}

interface AccessDeviceRecord {
  deviceId: string;
  label: string;
  platform: AccessDevicePlatform;
  requestedUsername: string;
  boundUsername: string;
  status: AccessDeviceStatus;
  createdAt: string;
  updatedAt: string;
  lastSeenAt: string;
}

interface PersistentSessionRecord {
  username: string;
  deviceId: string;
  createdAt: number;
  lastSeenAt: number;
}

interface AccessStoreData {
  version: 1;
  deviceLockEnabled: boolean;
  deviceLockMode: AccessDeviceLockMode;
  adminPasswordHash: string | null;
  users: Record<string, AccessUserRecord>;
  devices: Record<string, AccessDeviceRecord>;
  persistentSessions: Record<string, PersistentSessionRecord>;
}

interface AccessSessionEntry {
  username: string;
  deviceId: string;
  createdAt: number;
  lastSeenAt: number;
}

interface AdminSessionEntry {
  username: string;
  createdAt: number;
  lastSeenAt: number;
}

const OWNER_USERNAME = 'gantar';
const USERNAME_RE = /^[a-z0-9._-]{2,32}$/;
const DEVICE_ID_RE = /^[a-z0-9_-]{8,64}$/;
const TOKEN_RE = /^[a-f0-9]{64}$/;

const ACCESS_TOKEN_TTL_MS = 24 * 60 * 60 * 1000;
const REMEMBER_COOKIE_NAME = 'migpy_access_sid';
const REMEMBER_SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const REMEMBER_TOUCH_PERSIST_MS = 5 * 60 * 1000;
const MAX_PERSISTENT_SESSIONS = 1000;
const ADMIN_TOKEN_TTL_MS = 6 * 60 * 60 * 1000;
const RATE_WINDOW_MS = 60_000;
const RATE_MAX_ATTEMPTS = 25;
const MAX_USERS = 200;
const MAX_DEVICES = 500;
const MIN_USER_PASSWORD_LEN = 4;
const MIN_ADMIN_PASSWORD_LEN = 6;
const MAX_PASSWORD_LEN = 128;

const BASE_DATA_DIR = path.resolve(process.cwd(), '.data');
const DEFAULT_STORE_PATH = path.resolve(BASE_DATA_DIR, 'access-control.json');

function resolveStorePath(): string {
  const override = (process.env.ACCESS_STORE_PATH || '').trim();
  if (!override) return DEFAULT_STORE_PATH;
  const resolved = path.resolve(BASE_DATA_DIR, path.basename(override));
  if (!resolved.startsWith(BASE_DATA_DIR + path.sep)) {
    return DEFAULT_STORE_PATH;
  }
  return resolved;
}

function createEmptyStore(): AccessStoreData {
  return {
    version: 1,
    deviceLockEnabled: true,
    deviceLockMode: 'auto_first',
    adminPasswordHash: null,
    users: {},
    devices: {},
    persistentSessions: {},
  };
}

function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${derived}`;
}

function verifyPassword(password: string, storedHash: string | null | undefined): boolean {
  if (!storedHash || typeof storedHash !== 'string') return false;
  const sep = storedHash.indexOf(':');
  if (sep <= 0) return false;
  const salt = storedHash.slice(0, sep);
  const expectedHex = storedHash.slice(sep + 1);
  if (!/^[a-f0-9]+$/i.test(salt) || !/^[a-f0-9]{128}$/i.test(expectedHex)) {
    return false;
  }
  const actualBuf = crypto.scryptSync(password, salt, 64);
  const expectedBuf = Buffer.from(expectedHex, 'hex');
  if (actualBuf.length !== expectedBuf.length) return false;
  return crypto.timingSafeEqual(actualBuf, expectedBuf);
}

function safeEqualText(a: string, b: string): boolean {
  const aHash = crypto.createHash('sha256').update(a, 'utf8').digest();
  const bHash = crypto.createHash('sha256').update(b, 'utf8').digest();
  return crypto.timingSafeEqual(aHash, bHash);
}

function normalizeUsername(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return raw.trim().toLowerCase();
}

function normalizeDeviceId(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return raw.trim().toLowerCase();
}

function normalizePlatform(raw: unknown): AccessDevicePlatform {
  return raw === 'android-apk' ? 'android-apk' : 'web';
}

function sanitizeLabel(raw: unknown, fallback: string): string {
  if (typeof raw !== 'string') return fallback;
  const cleaned = raw.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 120);
  return cleaned || fallback;
}

function extractBearer(req: express.Request): string | null {
  const header = req.headers.authorization;
  if (!header || typeof header !== 'string' || !header.startsWith('Bearer ')) {
    return null;
  }
  const token = header.slice(7).trim();
  return TOKEN_RE.test(token) ? token : null;
}

function hashSessionToken(rawToken: string): string {
  return crypto.createHash('sha256').update(rawToken, 'utf8').digest('hex');
}

function parseCookies(req: express.Request): Record<string, string> {
  const header = req.headers.cookie;
  const out: Record<string, string> = {};
  if (!header || typeof header !== 'string') return out;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    const name = part.slice(0, eq).trim();
    const val = part.slice(eq + 1).trim();
    if (!name) continue;
    try {
      out[name] = decodeURIComponent(val);
    } catch {
      out[name] = val;
    }
  }
  return out;
}

function extractRememberCookie(req: express.Request): string | null {
  const cookies = parseCookies(req);
  const raw = cookies[REMEMBER_COOKIE_NAME];
  if (!raw || !TOKEN_RE.test(raw)) return null;
  return raw;
}

function getRequestHost(req: express.Request): string {
  const fwd = req.headers['x-forwarded-host'];
  const raw =
    typeof fwd === 'string' && fwd.trim()
      ? fwd.split(',')[0].trim()
      : typeof req.headers.host === 'string'
        ? req.headers.host.trim()
        : '';
  return raw.toLowerCase();
}

function isOriginSameHost(req: express.Request): boolean {
  const origin = req.headers.origin;
  if (typeof origin !== 'string' || !origin.trim()) return false;
  const reqHost = getRequestHost(req);
  if (!reqHost) return false;
  try {
    return new URL(origin).host.toLowerCase() === reqHost;
  } catch {
    return false;
  }
}

function isTrustedCookieRequest(req: express.Request): boolean {
  const origin = req.headers.origin;
  if (typeof origin === 'string' && origin.trim()) {
    return isOriginSameHost(req);
  }
  const xrw = req.headers['x-requested-with'];
  return typeof xrw === 'string' && xrw.trim().length > 0;
}

function isHttpsRequest(req: express.Request): boolean {
  if (req.secure) return true;
  const proto = req.headers['x-forwarded-proto'];
  if (typeof proto === 'string') {
    return proto.split(',')[0].trim().toLowerCase() === 'https';
  }
  return false;
}

function setRememberCookie(res: express.Response, req: express.Request, rawToken: string): void {
  const maxAgeSec = Math.floor(REMEMBER_SESSION_TTL_MS / 1000);
  const parts = [
    `${REMEMBER_COOKIE_NAME}=${rawToken}`,
    'Path=/',
    `Max-Age=${maxAgeSec}`,
    'HttpOnly',
  ];
  if (isHttpsRequest(req)) {
    parts.push('Secure', 'SameSite=None', 'Partitioned');
  } else {
    parts.push('SameSite=Lax');
  }
  res.append('Set-Cookie', parts.join('; '));
}

function clearRememberCookie(res: express.Response, req: express.Request): void {
  const parts = [
    `${REMEMBER_COOKIE_NAME}=`,
    'Path=/',
    'Max-Age=0',
    'Expires=Thu, 01 Jan 1970 00:00:00 GMT',
    'HttpOnly',
  ];
  if (isHttpsRequest(req)) {
    parts.push('Secure', 'SameSite=None', 'Partitioned');
  } else {
    parts.push('SameSite=Lax');
  }
  res.append('Set-Cookie', parts.join('; '));
}

function getEnvAdminPassword(): string {
  return (process.env.ADMIN_PASSWORD || '').trim();
}

function isStoreLoadedValid(raw: unknown): raw is Partial<AccessStoreData> {
  return Boolean(raw && typeof raw === 'object' && !Array.isArray(raw));
}

function sanitizeLoadedStore(raw: unknown): AccessStoreData {
  const next = createEmptyStore();
  if (!isStoreLoadedValid(raw)) return next;

  if (raw.deviceLockMode === 'auto_first' || raw.deviceLockMode === 'manual_approve' || raw.deviceLockMode === 'off') {
    next.deviceLockMode = raw.deviceLockMode;
    next.deviceLockEnabled = raw.deviceLockMode !== 'off';
  } else if (typeof raw.deviceLockEnabled === 'boolean') {
    next.deviceLockEnabled = raw.deviceLockEnabled;
    next.deviceLockMode = raw.deviceLockEnabled ? 'manual_approve' : 'off';
  }
  if (typeof raw.adminPasswordHash === 'string' && raw.adminPasswordHash.includes(':')) {
    next.adminPasswordHash = raw.adminPasswordHash;
  }
  if (raw.users && typeof raw.users === 'object' && !Array.isArray(raw.users)) {
    for (const [key, val] of Object.entries(raw.users)) {
      const uname = normalizeUsername(key);
      if (!USERNAME_RE.test(uname) || !val || typeof val !== 'object') continue;
      const rec = val as Partial<AccessUserRecord>;
      if (typeof rec.passwordHash !== 'string' || !rec.passwordHash.includes(':')) continue;
      const nowIso = new Date().toISOString();
      next.users[uname] = {
        username: uname,
        passwordHash: rec.passwordHash,
        enabled: rec.enabled !== false,
        bypassDeviceLock: Boolean(rec.bypassDeviceLock),
        createdAt: typeof rec.createdAt === 'string' ? rec.createdAt : nowIso,
        updatedAt: typeof rec.updatedAt === 'string' ? rec.updatedAt : nowIso,
      };
    }
  }
  if (raw.devices && typeof raw.devices === 'object' && !Array.isArray(raw.devices)) {
    for (const [key, val] of Object.entries(raw.devices)) {
      const did = normalizeDeviceId(key);
      if (!DEVICE_ID_RE.test(did) || !val || typeof val !== 'object') continue;
      const rec = val as Partial<AccessDeviceRecord>;
      const status: AccessDeviceStatus =
        rec.status === 'approved' || rec.status === 'blocked' || rec.status === 'pending'
          ? rec.status
          : 'pending';
      const boundRaw = normalizeUsername(rec.boundUsername);
      const boundUsername = USERNAME_RE.test(boundRaw) ? boundRaw : '';
      const reqUserRaw = normalizeUsername(rec.requestedUsername);
      const requestedUsername = USERNAME_RE.test(reqUserRaw) ? reqUserRaw : 'unknown';
      const nowIso = new Date().toISOString();
      next.devices[did] = {
        deviceId: did,
        label: sanitizeLabel(rec.label, 'Perangkat'),
        platform: normalizePlatform(rec.platform),
        requestedUsername,
        boundUsername,
        status,
        createdAt: typeof rec.createdAt === 'string' ? rec.createdAt : nowIso,
        updatedAt: typeof rec.updatedAt === 'string' ? rec.updatedAt : nowIso,
        lastSeenAt: typeof rec.lastSeenAt === 'string' ? rec.lastSeenAt : nowIso,
      };
    }
  }
  if (raw.persistentSessions && typeof raw.persistentSessions === 'object' && !Array.isArray(raw.persistentSessions)) {
    const nowMs = Date.now();
    const candidates: Array<[string, PersistentSessionRecord]> = [];
    for (const [tokenHash, val] of Object.entries(raw.persistentSessions)) {
      if (!TOKEN_RE.test(tokenHash) || !val || typeof val !== 'object') continue;
      const rec = val as Partial<PersistentSessionRecord>;
      const uname = normalizeUsername(rec.username);
      const did = normalizeDeviceId(rec.deviceId);
      const createdAt = typeof rec.createdAt === 'number' && Number.isFinite(rec.createdAt) ? rec.createdAt : 0;
      const lastSeenAt = typeof rec.lastSeenAt === 'number' && Number.isFinite(rec.lastSeenAt) ? rec.lastSeenAt : 0;
      if (!USERNAME_RE.test(uname)) continue;
      if (!DEVICE_ID_RE.test(did) && did !== 'owner-initial-device') continue;
      if (createdAt <= 0 || lastSeenAt <= 0 || nowMs - lastSeenAt > REMEMBER_SESSION_TTL_MS) continue;
      candidates.push([tokenHash, { username: uname, deviceId: did, createdAt, lastSeenAt }]);
    }
    candidates.sort((a, b) => b[1].lastSeenAt - a[1].lastSeenAt);
    for (const [tokenHash, rec] of candidates.slice(0, MAX_PERSISTENT_SESSIONS)) {
      next.persistentSessions[tokenHash] = rec;
    }
  }
  return next;
}

function serializeUserPublic(user: AccessUserRecord) {
  return {
    username: user.username,
    enabled: user.enabled,
    bypassDeviceLock: user.bypassDeviceLock,
    createdAt: user.createdAt,
    updatedAt: user.updatedAt,
  };
}

export type AccessValidationResult =
  | { ok: true; token: string; username: string; deviceId: string }
  | { ok: false; status: number; code: string; error: string; deviceId?: string };

let activeReaperTimer: ReturnType<typeof setInterval> | null = null;
let activeValidateAccessRequest: ((req: express.Request) => AccessValidationResult) | null = null;
let activeIsAccessTokenStillValid:
  | ((token: string | null | undefined, deviceId?: string | null) => boolean)
  | null = null;

export function validateAccessRequest(req: express.Request): AccessValidationResult {
  if (!activeValidateAccessRequest) {
    return {
      ok: false,
      status: 503,
      code: 'ACCESS_NOT_READY',
      error: 'Layanan validasi akses belum siap.',
    };
  }
  return activeValidateAccessRequest(req);
}

export function isAccessTokenStillValid(
  token: string | null | undefined,
  deviceId?: string | null
): boolean {
  if (!activeIsAccessTokenStillValid) return false;
  return activeIsAccessTokenStillValid(token, deviceId);
}

export function destroyAccessTimers(): void {
  if (activeReaperTimer) {
    clearInterval(activeReaperTimer);
    activeReaperTimer = null;
  }
}

export function mountAccessControlRoutes(app: express.Express): void {
  const storePath = resolveStorePath();
  let store: AccessStoreData = createEmptyStore();

  const loadStore = (): void => {
    try {
      if (!fs.existsSync(storePath)) return;
      const text = fs.readFileSync(storePath, 'utf8');
      store = sanitizeLoadedStore(JSON.parse(text));
    } catch {
      store = createEmptyStore();
    }
  };

  const persistStore = (): void => {
    fs.mkdirSync(BASE_DATA_DIR, { recursive: true, mode: 0o700 });
    const tmpPath = `${storePath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(store, null, 2), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmpPath, storePath);
  };

  loadStore();

  const accessTokens = new Map<string, AccessSessionEntry>();
  const adminTokens = new Map<string, AdminSessionEntry>();
  const rateBuckets = new Map<string, number[]>();

  const checkRateLimit = (req: express.Request, scope: string): boolean => {
    const ip = (req.ip || req.socket?.remoteAddress || 'unknown').trim();
    const key = `${scope}:${ip}`;
    const now = Date.now();
    const prev = rateBuckets.get(key) ?? [];
    const recent = prev.filter((ts) => now - ts < RATE_WINDOW_MS);
    if (recent.length >= RATE_MAX_ATTEMPTS) {
      rateBuckets.set(key, recent);
      return false;
    }
    recent.push(now);
    rateBuckets.set(key, recent);
    return true;
  };

  const issuePersistentSession = (
    res: express.Response,
    req: express.Request,
    username: string,
    deviceId: string,
    prevBodyToken?: string | null
  ): string => {
    const prevRaw = extractRememberCookie(req);
    if (prevRaw) {
      delete store.persistentSessions[hashSessionToken(prevRaw)];
    }
    if (prevBodyToken && TOKEN_RE.test(prevBodyToken)) {
      delete store.persistentSessions[hashSessionToken(prevBodyToken)];
    }
    const keys = Object.keys(store.persistentSessions);
    if (keys.length >= MAX_PERSISTENT_SESSIONS) {
      keys.sort(
        (a, b) => store.persistentSessions[a].lastSeenAt - store.persistentSessions[b].lastSeenAt
      );
      const excess = keys.length - MAX_PERSISTENT_SESSIONS + 1;
      for (let i = 0; i < excess; i++) {
        delete store.persistentSessions[keys[i]];
      }
    }
    const rawCookieToken = crypto.randomBytes(32).toString('hex');
    const nowMs = Date.now();
    store.persistentSessions[hashSessionToken(rawCookieToken)] = {
      username,
      deviceId,
      createdAt: nowMs,
      lastSeenAt: nowMs,
    };
    persistStore();
    setRememberCookie(res, req, rawCookieToken);
    return rawCookieToken;
  };

  const revokeTokensForUser = (username: string): void => {
    for (const [tok, entry] of accessTokens.entries()) {
      if (entry.username === username) {
        accessTokens.delete(tok);
      }
    }
    let mutated = false;
    for (const [hash, entry] of Object.entries(store.persistentSessions)) {
      if (entry.username === username) {
        delete store.persistentSessions[hash];
        mutated = true;
      }
    }
    if (mutated) persistStore();
  };

  const revokeTokensForDevice = (deviceId: string, keepBoundUser?: string): void => {
    for (const [tok, entry] of accessTokens.entries()) {
      if (entry.deviceId !== deviceId) continue;
      if (!keepBoundUser || entry.username !== keepBoundUser) {
        accessTokens.delete(tok);
      }
    }
    let mutated = false;
    for (const [hash, entry] of Object.entries(store.persistentSessions)) {
      if (entry.deviceId !== deviceId) continue;
      if (!keepBoundUser || entry.username !== keepBoundUser) {
        delete store.persistentSessions[hash];
        mutated = true;
      }
    }
    if (mutated) persistStore();
  };

  const isAdminConfigured = (): boolean => {
    return getEnvAdminPassword().length > 0 || Boolean(store.adminPasswordHash);
  };

  const verifyAdminPassword = (candidate: string): boolean => {
    const envPass = getEnvAdminPassword();
    if (envPass.length > 0) {
      return safeEqualText(candidate, envPass);
    }
    return verifyPassword(candidate, store.adminPasswordHash);
  };

  const requireAdmin: express.RequestHandler = (req, res, next) => {
    const accessCheck = activeValidateAccessRequest ? activeValidateAccessRequest(req) : null;
    if (!accessCheck || !accessCheck.ok || accessCheck.username !== OWNER_USERNAME) {
      res.status(403).json({
        ok: false,
        code: 'ADMIN_ONLY_GANTAR',
        error: `Panel admin hanya khusus untuk username "${OWNER_USERNAME}".`,
      });
      return;
    }
    const token = extractBearer(req);
    const entry = token ? adminTokens.get(token) : undefined;
    const now = Date.now();
    if (!entry || entry.username !== OWNER_USERNAME || now - entry.lastSeenAt > ADMIN_TOKEN_TTL_MS) {
      if (token) adminTokens.delete(token);
      res.status(401).json({
        ok: false,
        code: 'ADMIN_AUTH_REQUIRED',
        error: 'Silakan login admin terlebih dahulu.',
      });
      return;
    }
    entry.lastSeenAt = now;
    next();
  };

  const findOtherApprovedBoundDevice = (
    username: string,
    excludeDeviceId: string
  ): AccessDeviceRecord | undefined => {
    return Object.values(store.devices).find(
      (d) =>
        d.deviceId !== excludeDeviceId &&
        d.status === 'approved' &&
        d.boundUsername === username
    );
  };

  const evaluateUserDeviceAccess = (
    username: string,
    deviceId: string
  ):
    | { allowed: true; user: AccessUserRecord }
    | { allowed: false; status: number; code: string; error: string } => {
    const user = store.users[username];
    if (username === OWNER_USERNAME && getEnvAdminPassword().length > 0) {
      if (user && !user.enabled) {
        return {
          allowed: false,
          status: 403,
          code: 'USER_DISABLED',
          error: 'Akun dinonaktifkan oleh admin.',
        };
      }
      return {
        allowed: true,
        user:
          user ?? {
            username: OWNER_USERNAME,
            passwordHash: '',
            enabled: true,
            bypassDeviceLock: true,
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          },
      };
    }
    if (!user) {
      return {
        allowed: false,
        status: 401,
        code: 'USER_REMOVED',
        error: 'Akun sudah dihapus oleh admin.',
      };
    }
    if (!user.enabled) {
      return {
        allowed: false,
        status: 403,
        code: 'USER_DISABLED',
        error: 'Akun dinonaktifkan oleh admin.',
      };
    }
    if (username !== OWNER_USERNAME && store.deviceLockMode !== 'off' && !user.bypassDeviceLock) {
      const device = store.devices[deviceId];
      if (device && device.status === 'blocked') {
        return {
          allowed: false,
          status: 403,
          code: 'DEVICE_BLOCKED',
          error: 'Perangkat ini diblokir oleh admin.',
        };
      }
      if (device && device.boundUsername && device.boundUsername !== username) {
        return {
          allowed: false,
          status: 403,
          code: 'DEVICE_BOUND_OTHER',
          error: `Perangkat ini terkunci khusus untuk akun "${device.boundUsername}".`,
        };
      }
      const otherBound = findOtherApprovedBoundDevice(username, deviceId);
      if (otherBound) {
        return {
          allowed: false,
          status: 403,
          code: 'USER_BOUND_OTHER_DEVICE',
          error: `Akun "${username}" sudah terkunci di perangkat lain (${otherBound.label}). Minta admin klik Reset HP atau Pindah ke HP Ini.`,
        };
      }
      if (!device || device.status === 'pending') {
        return {
          allowed: false,
          status: 403,
          code: 'DEVICE_PENDING',
          error: 'Perangkat baru menunggu izin admin. Kirim Device ID di bawah ke admin.',
        };
      }
    }
    return { allowed: true, user };
  };

  const revokeInvalidActiveTokens = (): void => {
    for (const [tok, entry] of accessTokens.entries()) {
      const decision = evaluateUserDeviceAccess(entry.username, entry.deviceId);
      if (!decision.allowed) {
        accessTokens.delete(tok);
      }
    }
    let mutated = false;
    for (const [hash, entry] of Object.entries(store.persistentSessions)) {
      const decision = evaluateUserDeviceAccess(entry.username, entry.deviceId);
      if (!decision.allowed) {
        delete store.persistentSessions[hash];
        mutated = true;
      }
    }
    if (mutated) persistStore();
  };

  activeValidateAccessRequest = (req: express.Request) => {
    const headerToken = req.headers['x-access-token'];
    const token =
      typeof headerToken === 'string' && TOKEN_RE.test(headerToken.trim())
        ? headerToken.trim()
        : null;
    if (!token) {
      return {
        ok: false,
        status: 401,
        code: 'ACCESS_TOKEN_REQUIRED',
        error: 'Silakan login akun & verifikasi perangkat terlebih dahulu.',
      };
    }
    const entry = accessTokens.get(token);
    const now = Date.now();
    if (!entry || now - entry.lastSeenAt > ACCESS_TOKEN_TTL_MS) {
      accessTokens.delete(token);
      return {
        ok: false,
        status: 401,
        code: 'TOKEN_EXPIRED',
        error: 'Sesi login berakhir. Silakan masuk ulang.',
      };
    }
    const headerDevice = req.headers['x-device-id'];
    const deviceId = normalizeDeviceId(headerDevice);
    if (!deviceId || deviceId !== entry.deviceId) {
      return {
        ok: false,
        status: 403,
        code: 'DEVICE_MISMATCH',
        error: 'Device ID tidak cocok dengan sesi login.',
      };
    }
    const decision = evaluateUserDeviceAccess(entry.username, entry.deviceId);
    if (!decision.allowed) {
      accessTokens.delete(token);
      return {
        ok: false,
        status: decision.status,
        code: decision.code,
        error: decision.error,
        deviceId: entry.deviceId,
      };
    }
    entry.lastSeenAt = now;
    return { ok: true, token, username: entry.username, deviceId: entry.deviceId };
  };

  activeIsAccessTokenStillValid = (token: string | null | undefined, deviceId?: string | null) => {
    if (!token) return false;
    const entry = accessTokens.get(token);
    if (!entry || Date.now() - entry.lastSeenAt > ACCESS_TOKEN_TTL_MS) {
      if (token) accessTokens.delete(token);
      return false;
    }
    if (deviceId && normalizeDeviceId(deviceId) !== entry.deviceId) return false;
    return evaluateUserDeviceAccess(entry.username, entry.deviceId).allowed;
  };

  destroyAccessTimers();
  activeReaperTimer = setInterval(() => {
    const now = Date.now();
    for (const [tok, entry] of accessTokens.entries()) {
      if (now - entry.lastSeenAt > ACCESS_TOKEN_TTL_MS) accessTokens.delete(tok);
    }
    for (const [tok, entry] of adminTokens.entries()) {
      if (now - entry.lastSeenAt > ADMIN_TOKEN_TTL_MS) adminTokens.delete(tok);
    }
    let mutated = false;
    for (const [hash, entry] of Object.entries(store.persistentSessions)) {
      if (now - entry.lastSeenAt > REMEMBER_SESSION_TTL_MS) {
        delete store.persistentSessions[hash];
        mutated = true;
      }
    }
    if (mutated) persistStore();
    for (const [key, list] of rateBuckets.entries()) {
      const fresh = list.filter((ts) => now - ts < RATE_WINDOW_MS);
      if (fresh.length === 0) rateBuckets.delete(key);
      else rateBuckets.set(key, fresh);
    }
  }, 60_000);
  if (typeof activeReaperTimer.unref === 'function') {
    activeReaperTimer.unref();
  }

  app.get('/api/access/status', (_req, res) => {
    const ownerNeedsSetup = !isAdminConfigured() && !store.users[OWNER_USERNAME];
    res.json({
      ok: true,
      adminConfigured: isAdminConfigured(),
      ownerNeedsSetup,
      deviceLockEnabled: store.deviceLockMode !== 'off',
      deviceLockMode: store.deviceLockMode,
    });
  });

  app.post('/api/access/login', (req, res) => {
    if (!checkRateLimit(req, 'login')) {
      res.status(429).json({ ok: false, error: 'Terlalu banyak percobaan. Tunggu sebentar.' });
      return;
    }
    const body = (req.body ?? {}) as Record<string, unknown>;
    const username = normalizeUsername(body.username);
    const password = typeof body.password === 'string' ? body.password : '';
    const deviceId = normalizeDeviceId(body.deviceId);
    const platform = normalizePlatform(body.platform);
    const label = sanitizeLabel(
      body.deviceLabel,
      platform === 'android-apk' ? 'Android APK' : 'Web Browser'
    );

    if (!USERNAME_RE.test(username)) {
      res.status(400).json({ ok: false, error: 'Format username tidak valid.' });
      return;
    }
    if (!password || password.length > MAX_PASSWORD_LEN) {
      res.status(400).json({ ok: false, error: 'Password tidak valid.' });
      return;
    }
    if (!DEVICE_ID_RE.test(deviceId)) {
      res.status(400).json({ ok: false, error: 'Device ID tidak valid.' });
      return;
    }

    const user = store.users[username];
    const isOwnerEnvLogin =
      username === OWNER_USERNAME &&
      getEnvAdminPassword().length > 0 &&
      safeEqualText(password, getEnvAdminPassword());
    const validUserPass = user ? verifyPassword(password, user.passwordHash) : false;

    if (!isOwnerEnvLogin && (!user || !validUserPass)) {
      res.status(401).json({ ok: false, code: 'INVALID_CREDENTIALS', error: 'Username atau password salah.' });
      return;
    }
    if (user && !user.enabled) {
      res.status(403).json({ ok: false, code: 'USER_DISABLED', error: 'Akun dinonaktifkan oleh admin.' });
      return;
    }

    const nowIso = new Date().toISOString();
    const existingDevice = store.devices[deviceId];
    if (!existingDevice) {
      if (Object.keys(store.devices).length >= MAX_DEVICES) {
        res.status(503).json({ ok: false, error: 'Batas daftar perangkat penuh.' });
        return;
      }
      // Register new devices as pending by default.
      store.devices[deviceId] = {
        deviceId,
        label,
        platform,
        requestedUsername: username,
        boundUsername: '',
        status: 'pending',
        createdAt: nowIso,
        updatedAt: nowIso,
        lastSeenAt: nowIso,
      };
      persistStore();
    } else {
      existingDevice.label = label;
      existingDevice.platform = platform;
      existingDevice.lastSeenAt = nowIso;
      if (existingDevice.status === 'pending') {
        existingDevice.requestedUsername = username;
      }
      persistStore();
    }

    // In auto_first mode, automatically lock the user's very first device 1-to-1
    // so legitimate users don't get stuck pending, while any 2nd device or blocked
    // device is still strictly rejected.
    const activeDevice = store.devices[deviceId];
    const effectiveBypass = username === OWNER_USERNAME || Boolean(user?.bypassDeviceLock);
    if (
      store.deviceLockMode === 'auto_first' &&
      !effectiveBypass &&
      activeDevice &&
      activeDevice.status === 'pending' &&
      (!activeDevice.boundUsername || activeDevice.boundUsername === username) &&
      !findOtherApprovedBoundDevice(username, deviceId)
    ) {
      activeDevice.status = 'approved';
      activeDevice.boundUsername = username;
      activeDevice.updatedAt = nowIso;
      persistStore();
    }

    const decision = evaluateUserDeviceAccess(username, deviceId);
    if (!decision.allowed) {
      res.status(decision.status).json({
        ok: false,
        code: decision.code,
        error: decision.error,
        deviceId,
      });
      return;
    }

    const token = crypto.randomBytes(32).toString('hex');
    const nowMs = Date.now();
    accessTokens.set(token, {
      username,
      deviceId,
      createdAt: nowMs,
      lastSeenAt: nowMs,
    });
    const prevRememberToken =
      typeof body.rememberToken === 'string' && TOKEN_RE.test(body.rememberToken.trim())
        ? body.rememberToken.trim()
        : null;
    const rememberToken = issuePersistentSession(res, req, username, deviceId, prevRememberToken);

    res.json({
      ok: true,
      accessToken: token,
      rememberToken,
      username,
      deviceId,
      deviceLockEnabled: store.deviceLockMode !== 'off',
      deviceLockMode: store.deviceLockMode,
    });
  });

  app.post('/api/access/verify', (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const requestedDeviceId = normalizeDeviceId(body.deviceId);
    const now = Date.now();

    const bearerToken = extractBearer(req);
    const bearerEntry = bearerToken ? accessTokens.get(bearerToken) : undefined;
    if (bearerEntry && now - bearerEntry.lastSeenAt <= ACCESS_TOKEN_TTL_MS) {
      if (requestedDeviceId && requestedDeviceId !== bearerEntry.deviceId) {
        accessTokens.delete(bearerToken!);
        res.status(403).json({
          ok: false,
          code: 'DEVICE_MISMATCH',
          error: 'Perangkat tidak cocok dengan sesi login.',
        });
        return;
      }

      const decision = evaluateUserDeviceAccess(bearerEntry.username, bearerEntry.deviceId);
      if (!decision.allowed) {
        accessTokens.delete(bearerToken!);
        res.status(decision.status).json({
          ok: false,
          code: decision.code,
          error: decision.error,
          deviceId: bearerEntry.deviceId,
        });
        return;
      }

      bearerEntry.lastSeenAt = now;
      const device = store.devices[bearerEntry.deviceId];
      if (device) {
        device.lastSeenAt = new Date().toISOString();
      }
      let activeRememberToken: string | undefined;
      if (isTrustedCookieRequest(req)) {
        const cookieToken = extractRememberCookie(req);
        if (cookieToken) {
          const cookieHash = hashSessionToken(cookieToken);
          const persisted = store.persistentSessions[cookieHash];
          if (
            persisted &&
            persisted.username === bearerEntry.username &&
            persisted.deviceId === bearerEntry.deviceId
          ) {
            const prevSeen = persisted.lastSeenAt;
            persisted.lastSeenAt = now;
            activeRememberToken = cookieToken;
            if (now - prevSeen > REMEMBER_TOUCH_PERSIST_MS) {
              persistStore();
              setRememberCookie(res, req, cookieToken);
            }
          }
        }
      }
      if (!activeRememberToken && typeof body.rememberToken === 'string') {
        const candidate = body.rememberToken.trim();
        if (TOKEN_RE.test(candidate)) {
          const candHash = hashSessionToken(candidate);
          const persisted = store.persistentSessions[candHash];
          if (
            persisted &&
            persisted.username === bearerEntry.username &&
            persisted.deviceId === bearerEntry.deviceId
          ) {
            const prevSeen = persisted.lastSeenAt;
            persisted.lastSeenAt = now;
            activeRememberToken = candidate;
            if (now - prevSeen > REMEMBER_TOUCH_PERSIST_MS) {
              persistStore();
            }
          }
        }
      }

      res.json({
        ok: true,
        username: bearerEntry.username,
        deviceId: bearerEntry.deviceId,
        rememberToken: activeRememberToken,
        deviceLockEnabled: store.deviceLockMode !== 'off',
        deviceLockMode: store.deviceLockMode,
      });
      return;
    }
    if (bearerToken) accessTokens.delete(bearerToken);

    // Fallback: restore session from explicit body rememberToken (for APK cross-origin DUEL<->FLOOD)
    // or from persisted HttpOnly cookie (same-origin browser).
    const bodyRememberToken =
      typeof body.rememberToken === 'string' && TOKEN_RE.test(body.rememberToken.trim())
        ? body.rememberToken.trim()
        : null;
    const rawCookieToken = extractRememberCookie(req);

    let usingBodyToken = false;
    let rawRestoreToken: string | null = null;
    if (bodyRememberToken) {
      rawRestoreToken = bodyRememberToken;
      usingBodyToken = true;
    } else if (rawCookieToken) {
      if (!isTrustedCookieRequest(req)) {
        res.status(403).json({
          ok: false,
          code: 'UNTRUSTED_ORIGIN',
          error: 'Permintaan sesi tidak diizinkan dari asal ini.',
        });
        return;
      }
      rawRestoreToken = rawCookieToken;
    }

    if (!rawRestoreToken) {
      res.status(401).json({
        ok: false,
        code: 'TOKEN_EXPIRED',
        error: 'Sesi login berakhir. Silakan masuk ulang.',
      });
      return;
    }

    const restoreHash = hashSessionToken(rawRestoreToken);
    const persisted = store.persistentSessions[restoreHash];
    if (!persisted || now - persisted.lastSeenAt > REMEMBER_SESSION_TTL_MS) {
      if (persisted) {
        delete store.persistentSessions[restoreHash];
        persistStore();
      }
      if (!usingBodyToken) clearRememberCookie(res, req);
      res.status(401).json({
        ok: false,
        code: 'TOKEN_EXPIRED',
        error: 'Sesi login berakhir. Silakan masuk ulang.',
      });
      return;
    }

    if (
      !requestedDeviceId ||
      (persisted.deviceId !== 'owner-initial-device' && requestedDeviceId !== persisted.deviceId)
    ) {
      delete store.persistentSessions[restoreHash];
      persistStore();
      if (!usingBodyToken) clearRememberCookie(res, req);
      res.status(403).json({
        ok: false,
        code: 'DEVICE_MISMATCH',
        error: 'Perangkat tidak cocok dengan sesi login.',
      });
      return;
    }

    const decision = evaluateUserDeviceAccess(persisted.username, persisted.deviceId);
    if (!decision.allowed) {
      delete store.persistentSessions[restoreHash];
      persistStore();
      if (!usingBodyToken) clearRememberCookie(res, req);
      res.status(decision.status).json({
        ok: false,
        code: decision.code,
        error: decision.error,
        deviceId: persisted.deviceId,
      });
      return;
    }

    const prevSeen = persisted.lastSeenAt;
    persisted.lastSeenAt = now;
    const device = store.devices[persisted.deviceId];
    if (device) {
      device.lastSeenAt = new Date().toISOString();
    }
    if (now - prevSeen > REMEMBER_TOUCH_PERSIST_MS) {
      persistStore();
      if (!usingBodyToken || isTrustedCookieRequest(req)) {
        setRememberCookie(res, req, rawRestoreToken);
      }
    }

    const freshAccessToken = crypto.randomBytes(32).toString('hex');
    accessTokens.set(freshAccessToken, {
      username: persisted.username,
      deviceId: persisted.deviceId,
      createdAt: now,
      lastSeenAt: now,
    });

    res.json({
      ok: true,
      accessToken: freshAccessToken,
      rememberToken: rawRestoreToken,
      username: persisted.username,
      deviceId: persisted.deviceId,
      deviceLockEnabled: store.deviceLockMode !== 'off',
      deviceLockMode: store.deviceLockMode,
    });
  });

  app.post('/api/access/logout', (req, res) => {
    const token = extractBearer(req);
    if (token) accessTokens.delete(token);
    const body = (req.body ?? {}) as Record<string, unknown>;
    const bodyRememberToken =
      typeof body.rememberToken === 'string' && TOKEN_RE.test(body.rememberToken.trim())
        ? body.rememberToken.trim()
        : null;
    let mutated = false;
    if (bodyRememberToken) {
      const bodyHash = hashSessionToken(bodyRememberToken);
      if (store.persistentSessions[bodyHash]) {
        delete store.persistentSessions[bodyHash];
        mutated = true;
      }
    }
    if (isTrustedCookieRequest(req)) {
      const rawCookieToken = extractRememberCookie(req);
      if (rawCookieToken) {
        const cookieHash = hashSessionToken(rawCookieToken);
        if (store.persistentSessions[cookieHash]) {
          delete store.persistentSessions[cookieHash];
          mutated = true;
        }
      }
      clearRememberCookie(res, req);
    }
    if (mutated) persistStore();
    res.json({ ok: true });
  });

  app.post('/api/access/admin/setup', (req, res) => {
    if (!checkRateLimit(req, 'admin-setup')) {
      res.status(429).json({ ok: false, error: 'Terlalu banyak percobaan. Tunggu sebentar.' });
      return;
    }
    if (getEnvAdminPassword().length > 0) {
      res.status(403).json({
        ok: false,
        error: 'Password admin sudah dikonfigurasi di server (.env).',
      });
      return;
    }
    if (store.adminPasswordHash || store.users[OWNER_USERNAME]) {
      res.status(403).json({
        ok: false,
        error: `Akun admin "${OWNER_USERNAME}" sudah dibuat sebelumnya.`,
      });
      return;
    }
    const body = (req.body ?? {}) as Record<string, unknown>;
    const password = typeof body.password === 'string' ? body.password : '';
    const deviceId = normalizeDeviceId(body.deviceId);
    const platform = normalizePlatform(body.platform);
    const label = sanitizeLabel(
      body.deviceLabel,
      platform === 'android-apk' ? 'Android APK' : 'Web Browser'
    );
    if (password.length < MIN_ADMIN_PASSWORD_LEN || password.length > MAX_PASSWORD_LEN) {
      res.status(400).json({
        ok: false,
        error: `Password admin minimal ${MIN_ADMIN_PASSWORD_LEN} karakter.`,
      });
      return;
    }

    const hashed = hashPassword(password);
    const nowIso = new Date().toISOString();
    store.adminPasswordHash = hashed;
    store.users[OWNER_USERNAME] = {
      username: OWNER_USERNAME,
      passwordHash: hashed,
      enabled: true,
      bypassDeviceLock: true,
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    const effectiveDeviceId = DEVICE_ID_RE.test(deviceId) ? deviceId : 'owner-initial-device';
    if (DEVICE_ID_RE.test(deviceId) && !store.devices[deviceId]) {
      store.devices[deviceId] = {
        deviceId,
        label,
        platform,
        requestedUsername: OWNER_USERNAME,
        boundUsername: OWNER_USERNAME,
        status: 'approved',
        createdAt: nowIso,
        updatedAt: nowIso,
        lastSeenAt: nowIso,
      };
    }
    persistStore();

    const now = Date.now();
    const accessToken = crypto.randomBytes(32).toString('hex');
    accessTokens.set(accessToken, {
      username: OWNER_USERNAME,
      deviceId: effectiveDeviceId,
      createdAt: now,
      lastSeenAt: now,
    });
    const rememberToken = issuePersistentSession(res, req, OWNER_USERNAME, effectiveDeviceId);
    const adminToken = crypto.randomBytes(32).toString('hex');
    adminTokens.set(adminToken, { username: OWNER_USERNAME, createdAt: now, lastSeenAt: now });
    res.status(201).json({
      ok: true,
      accessToken,
      rememberToken,
      adminToken,
      username: OWNER_USERNAME,
      deviceId: effectiveDeviceId,
    });
  });

  app.post('/api/access/admin/login', (req, res) => {
    if (!checkRateLimit(req, 'admin-login')) {
      res.status(429).json({ ok: false, error: 'Terlalu banyak percobaan. Tunggu sebentar.' });
      return;
    }
    const accessCheck = activeValidateAccessRequest ? activeValidateAccessRequest(req) : null;
    if (!accessCheck || !accessCheck.ok || accessCheck.username !== OWNER_USERNAME) {
      res.status(403).json({
        ok: false,
        code: 'ADMIN_ONLY_GANTAR',
        error: `Panel admin hanya khusus untuk username "${OWNER_USERNAME}".`,
      });
      return;
    }
    if (!isAdminConfigured()) {
      res.status(409).json({
        ok: false,
        code: 'ADMIN_NOT_CONFIGURED',
        error: 'Password admin belum dibuat. Silakan atur terlebih dahulu.',
      });
      return;
    }
    const body = (req.body ?? {}) as Record<string, unknown>;
    const password = typeof body.password === 'string' ? body.password : '';
    if (!password || password.length > MAX_PASSWORD_LEN || !verifyAdminPassword(password)) {
      res.status(401).json({ ok: false, error: 'Password admin salah.' });
      return;
    }
    const adminToken = crypto.randomBytes(32).toString('hex');
    const now = Date.now();
    adminTokens.set(adminToken, { username: OWNER_USERNAME, createdAt: now, lastSeenAt: now });
    res.json({ ok: true, adminToken });
  });

  app.post('/api/access/admin/logout', (req, res) => {
    const token = extractBearer(req);
    if (token) adminTokens.delete(token);
    res.json({ ok: true });
  });

  app.get('/api/access/admin/overview', requireAdmin, (_req, res) => {
    const statusWeight: Record<AccessDeviceStatus, number> = {
      pending: 0,
      approved: 1,
      blocked: 2,
    };
    const devices = Object.values(store.devices).sort((a, b) => {
      const diff = statusWeight[a.status] - statusWeight[b.status];
      if (diff !== 0) return diff;
      return b.lastSeenAt.localeCompare(a.lastSeenAt);
    });
    const users = Object.values(store.users)
      .map((u) => {
        const boundDevice =
          devices.find((d) => d.status === 'approved' && d.boundUsername === u.username) ?? null;
        const pendingDevices = devices.filter(
          (d) => d.status === 'pending' && d.requestedUsername === u.username
        );
        return {
          ...serializeUserPublic(u),
          boundDevice,
          pendingDevices,
        };
      })
      .sort((a, b) => {
        if (a.username === OWNER_USERNAME) return -1;
        if (b.username === OWNER_USERNAME) return 1;
        return a.username.localeCompare(b.username);
      });
    res.json({
      ok: true,
      adminSource: getEnvAdminPassword().length > 0 ? 'env' : 'store',
      deviceLockEnabled: store.deviceLockMode !== 'off',
      deviceLockMode: store.deviceLockMode,
      users,
      devices,
    });
  });

  app.patch('/api/access/admin/config', requireAdmin, (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    if (body.deviceLockMode === 'auto_first' || body.deviceLockMode === 'manual_approve' || body.deviceLockMode === 'off') {
      store.deviceLockMode = body.deviceLockMode;
      store.deviceLockEnabled = body.deviceLockMode !== 'off';
    } else if (typeof body.deviceLockEnabled === 'boolean') {
      store.deviceLockEnabled = body.deviceLockEnabled;
      store.deviceLockMode = body.deviceLockEnabled ? 'manual_approve' : 'off';
    } else {
      res.status(400).json({ ok: false, error: 'Mode Lock Device tidak valid.' });
      return;
    }
    persistStore();
    revokeInvalidActiveTokens();
    res.json({
      ok: true,
      deviceLockEnabled: store.deviceLockEnabled,
      deviceLockMode: store.deviceLockMode,
    });
  });

  app.post('/api/access/admin/users', requireAdmin, (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const username = normalizeUsername(body.username);
    const password = typeof body.password === 'string' ? body.password : '';
    const enabled = body.enabled !== false;
    const bypassDeviceLock = Boolean(body.bypassDeviceLock);
    const rawDeviceId = typeof body.deviceId === 'string' ? normalizeDeviceId(body.deviceId) : '';
    const rawDeviceLabel = typeof body.deviceLabel === 'string' ? sanitizeLabel(body.deviceLabel, 'HP Terdaftar') : 'HP Terdaftar';

    if (!USERNAME_RE.test(username)) {
      res.status(400).json({
        ok: false,
        error: 'Username hanya boleh huruf kecil, angka, titik, garis bawah, atau strip (2-32 karakter).',
      });
      return;
    }
    if (password.length < MIN_USER_PASSWORD_LEN || password.length > MAX_PASSWORD_LEN) {
      res.status(400).json({
        ok: false,
        error: `Password minimal ${MIN_USER_PASSWORD_LEN} karakter.`,
      });
      return;
    }
    if (store.users[username]) {
      res.status(409).json({ ok: false, error: 'Username sudah ada.' });
      return;
    }
    if (Object.keys(store.users).length >= MAX_USERS) {
      res.status(400).json({ ok: false, error: 'Jumlah user mencapai batas maksimal.' });
      return;
    }
    if (rawDeviceId && !DEVICE_ID_RE.test(rawDeviceId)) {
      res.status(400).json({
        ok: false,
        error: 'Format Device ID tidak valid (8-64 karakter huruf kecil, angka, -, atau _).',
      });
      return;
    }
    if (rawDeviceId) {
      const existing = store.devices[rawDeviceId];
      if (existing && existing.boundUsername && existing.boundUsername !== username) {
        res.status(409).json({
          ok: false,
          error: `Device ID tersebut sudah terkunci untuk akun "${existing.boundUsername}".`,
        });
        return;
      }
      if (!existing && Object.keys(store.devices).length >= MAX_DEVICES) {
        res.status(503).json({ ok: false, error: 'Batas daftar perangkat penuh.' });
        return;
      }
    }

    const nowIso = new Date().toISOString();
    const record: AccessUserRecord = {
      username,
      passwordHash: hashPassword(password),
      enabled,
      bypassDeviceLock,
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    store.users[username] = record;

    let boundDevice: AccessDeviceRecord | null = null;
    if (rawDeviceId) {
      const existing = store.devices[rawDeviceId];
      if (existing) {
        existing.status = 'approved';
        existing.boundUsername = username;
        existing.requestedUsername = username;
        if (body.deviceLabel) existing.label = rawDeviceLabel;
        existing.updatedAt = nowIso;
        boundDevice = existing;
      } else {
        boundDevice = {
          deviceId: rawDeviceId,
          label: rawDeviceLabel,
          platform: rawDeviceId.startsWith('apk-') ? 'android-apk' : 'web',
          requestedUsername: username,
          boundUsername: username,
          status: 'approved',
          createdAt: nowIso,
          updatedAt: nowIso,
          lastSeenAt: nowIso,
        };
        store.devices[rawDeviceId] = boundDevice;
      }
    }

    persistStore();
    res.status(201).json({
      ok: true,
      user: {
        ...serializeUserPublic(record),
        boundDevice,
        pendingDevices: [],
      },
    });
  });

  app.patch('/api/access/admin/users/:username', requireAdmin, (req, res) => {
    const username = normalizeUsername(req.params.username);
    const user = store.users[username];
    if (!USERNAME_RE.test(username) || !user) {
      res.status(404).json({ ok: false, error: 'User tidak ditemukan.' });
      return;
    }
    const body = (req.body ?? {}) as Record<string, unknown>;
    let shouldRevoke = false;

    if (typeof body.password === 'string' && body.password.length > 0) {
      const minLen = username === OWNER_USERNAME ? MIN_ADMIN_PASSWORD_LEN : MIN_USER_PASSWORD_LEN;
      if (body.password.length < minLen || body.password.length > MAX_PASSWORD_LEN) {
        res.status(400).json({
          ok: false,
          error: `Password baru minimal ${minLen} karakter.`,
        });
        return;
      }
      const nextHash = hashPassword(body.password);
      user.passwordHash = nextHash;
      if (username === OWNER_USERNAME && getEnvAdminPassword().length === 0) {
        store.adminPasswordHash = nextHash;
      }
      shouldRevoke = true;
    }
    if (typeof body.enabled === 'boolean') {
      if (username === OWNER_USERNAME && !body.enabled) {
        res.status(400).json({
          ok: false,
          error: `Akun utama "${OWNER_USERNAME}" tidak dapat dinonaktifkan.`,
        });
        return;
      }
      user.enabled = body.enabled;
      if (!body.enabled) shouldRevoke = true;
    }
    if (typeof body.bypassDeviceLock === 'boolean') {
      user.bypassDeviceLock = username === OWNER_USERNAME ? true : body.bypassDeviceLock;
      if (!user.bypassDeviceLock) shouldRevoke = true;
    }
    user.updatedAt = new Date().toISOString();
    persistStore();

    if (shouldRevoke && username !== OWNER_USERNAME) {
      revokeTokensForUser(username);
    }
    revokeInvalidActiveTokens();
    res.json({ ok: true, user: serializeUserPublic(user) });
  });

  app.post('/api/access/admin/users/:username/reset-device', requireAdmin, (req, res) => {
    const username = normalizeUsername(req.params.username);
    if (!USERNAME_RE.test(username) || !store.users[username]) {
      res.status(404).json({ ok: false, error: 'User tidak ditemukan.' });
      return;
    }
    let removedCount = 0;
    for (const [did, dev] of Object.entries(store.devices)) {
      if (dev.boundUsername === username) {
        delete store.devices[did];
        revokeTokensForDevice(did);
        removedCount += 1;
      }
    }
    persistStore();
    if (username !== OWNER_USERNAME) {
      revokeTokensForUser(username);
    }
    res.json({ ok: true, username, removedCount });
  });

  app.delete('/api/access/admin/users/:username', requireAdmin, (req, res) => {
    const username = normalizeUsername(req.params.username);
    if (username === OWNER_USERNAME) {
      res.status(400).json({
        ok: false,
        error: `Akun utama "${OWNER_USERNAME}" tidak dapat dihapus.`,
      });
      return;
    }
    if (!USERNAME_RE.test(username) || !store.users[username]) {
      res.status(404).json({ ok: false, error: 'User tidak ditemukan.' });
      return;
    }
    delete store.users[username];
    for (const [did, dev] of Object.entries(store.devices)) {
      if (dev.boundUsername === username) {
        delete store.devices[did];
        revokeTokensForDevice(did);
      }
    }
    persistStore();
    revokeTokensForUser(username);
    res.json({ ok: true, deleted: username });
  });

  app.patch('/api/access/admin/devices/:deviceId', requireAdmin, (req, res) => {
    const deviceId = normalizeDeviceId(req.params.deviceId);
    const device = store.devices[deviceId];
    if (!DEVICE_ID_RE.test(deviceId) || !device) {
      res.status(404).json({ ok: false, error: 'Perangkat tidak ditemukan.' });
      return;
    }
    const body = (req.body ?? {}) as Record<string, unknown>;
    const replacePrevious = body.replacePrevious === true;
    const prevStatus = device.status;
    let nextStatus = device.status;
    let nextBound = device.boundUsername;

    if (typeof body.status === 'string') {
      if (body.status !== 'pending' && body.status !== 'approved' && body.status !== 'blocked') {
        res.status(400).json({ ok: false, error: 'Status perangkat tidak valid.' });
        return;
      }
      nextStatus = body.status;
    }
    if (typeof body.boundUsername === 'string') {
      const cleaned = normalizeUsername(body.boundUsername);
      if (cleaned !== '' && !USERNAME_RE.test(cleaned)) {
        res.status(400).json({ ok: false, error: 'Format username ikatan tidak valid.' });
        return;
      }
      nextBound = cleaned;
    } else if (
      prevStatus !== 'approved' &&
      nextStatus === 'approved' &&
      !nextBound &&
      USERNAME_RE.test(device.requestedUsername)
    ) {
      // Auto-lock newly approved device to the requesting username by default.
      nextBound = device.requestedUsername;
    }

    const nowIso = new Date().toISOString();
    if (nextStatus === 'approved' && nextBound) {
      const conflict = findOtherApprovedBoundDevice(nextBound, deviceId);
      if (conflict) {
        if (replacePrevious) {
          for (const other of Object.values(store.devices)) {
            if (other.deviceId !== deviceId && other.status === 'approved' && other.boundUsername === nextBound) {
              other.status = 'blocked';
              other.boundUsername = '';
              other.updatedAt = nowIso;
              revokeTokensForDevice(other.deviceId);
            }
          }
        } else {
          res.status(409).json({
            ok: false,
            code: 'USER_BOUND_OTHER_DEVICE',
            error: `Akun "${nextBound}" sudah terkunci di perangkat lain (${conflict.label}). Gunakan tombol "Pindah ke HP Ini".`,
          });
          return;
        }
      }
    }

    device.status = nextStatus;
    device.boundUsername = nextBound;
    if (typeof body.label === 'string') {
      device.label = sanitizeLabel(body.label, device.label);
    }
    device.updatedAt = nowIso;
    persistStore();

    if (device.status !== 'approved') {
      revokeTokensForDevice(deviceId);
    } else if (device.boundUsername) {
      revokeTokensForDevice(deviceId, device.boundUsername);
    }
    revokeInvalidActiveTokens();
    res.json({ ok: true, device });
  });

  app.delete('/api/access/admin/devices/:deviceId', requireAdmin, (req, res) => {
    const deviceId = normalizeDeviceId(req.params.deviceId);
    if (!DEVICE_ID_RE.test(deviceId) || !store.devices[deviceId]) {
      res.status(404).json({ ok: false, error: 'Perangkat tidak ditemukan.' });
      return;
    }
    delete store.devices[deviceId];
    persistStore();
    revokeTokensForDevice(deviceId);
    res.json({ ok: true, deleted: deviceId });
  });
}
