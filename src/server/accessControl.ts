import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type express from 'express';

export type AccessDeviceStatus = 'pending' | 'approved' | 'blocked';
export type AccessDevicePlatform = 'android-apk' | 'web';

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

interface AccessStoreData {
  version: 1;
  deviceLockEnabled: boolean;
  adminPasswordHash: string | null;
  users: Record<string, AccessUserRecord>;
  devices: Record<string, AccessDeviceRecord>;
}

interface AccessSessionEntry {
  username: string;
  deviceId: string;
  createdAt: number;
  lastSeenAt: number;
}

interface AdminSessionEntry {
  createdAt: number;
  lastSeenAt: number;
}

const USERNAME_RE = /^[a-z0-9._-]{2,32}$/;
const DEVICE_ID_RE = /^[a-z0-9_-]{8,64}$/;
const TOKEN_RE = /^[a-f0-9]{64}$/;

const ACCESS_TOKEN_TTL_MS = 24 * 60 * 60 * 1000;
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
    adminPasswordHash: null,
    users: {},
    devices: {},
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

function getEnvAdminPassword(): string {
  return (process.env.ADMIN_PASSWORD || '').trim();
}

function isStoreLoadedValid(raw: unknown): raw is Partial<AccessStoreData> {
  return Boolean(raw && typeof raw === 'object' && !Array.isArray(raw));
}

function sanitizeLoadedStore(raw: unknown): AccessStoreData {
  const next = createEmptyStore();
  if (!isStoreLoadedValid(raw)) return next;

  if (typeof raw.deviceLockEnabled === 'boolean') {
    next.deviceLockEnabled = raw.deviceLockEnabled;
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

let activeReaperTimer: ReturnType<typeof setInterval> | null = null;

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

  const revokeTokensForUser = (username: string): void => {
    for (const [tok, entry] of accessTokens.entries()) {
      if (entry.username === username) {
        accessTokens.delete(tok);
      }
    }
  };

  const revokeTokensForDevice = (deviceId: string, keepBoundUser?: string): void => {
    for (const [tok, entry] of accessTokens.entries()) {
      if (entry.deviceId !== deviceId) continue;
      if (!keepBoundUser || entry.username !== keepBoundUser) {
        accessTokens.delete(tok);
      }
    }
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
    const token = extractBearer(req);
    const entry = token ? adminTokens.get(token) : undefined;
    const now = Date.now();
    if (!entry || now - entry.lastSeenAt > ADMIN_TOKEN_TTL_MS) {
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

  const evaluateUserDeviceAccess = (
    username: string,
    deviceId: string
  ):
    | { allowed: true; user: AccessUserRecord }
    | { allowed: false; status: number; code: string; error: string } => {
    const user = store.users[username];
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
    if (store.deviceLockEnabled && !user.bypassDeviceLock) {
      const device = store.devices[deviceId];
      if (!device || device.status === 'pending') {
        return {
          allowed: false,
          status: 403,
          code: 'DEVICE_PENDING',
          error: 'Perangkat menunggu persetujuan admin.',
        };
      }
      if (device.status === 'blocked') {
        return {
          allowed: false,
          status: 403,
          code: 'DEVICE_BLOCKED',
          error: 'Perangkat ini diblokir oleh admin.',
        };
      }
      if (device.boundUsername && device.boundUsername !== username) {
        return {
          allowed: false,
          status: 403,
          code: 'DEVICE_BOUND_OTHER',
          error: `Perangkat ini terkunci khusus untuk user "${device.boundUsername}".`,
        };
      }
    }
    return { allowed: true, user };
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
    res.json({
      ok: true,
      adminConfigured: isAdminConfigured(),
      deviceLockEnabled: store.deviceLockEnabled,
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
    if (!user || !verifyPassword(password, user.passwordHash)) {
      res.status(401).json({ ok: false, code: 'INVALID_CREDENTIALS', error: 'Username atau password salah.' });
      return;
    }
    if (!user.enabled) {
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
      store.devices[deviceId] = {
        deviceId,
        label,
        platform,
        requestedUsername: username,
        boundUsername: '',
        status: store.deviceLockEnabled && !user.bypassDeviceLock ? 'pending' : 'approved',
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

    res.json({
      ok: true,
      accessToken: token,
      username,
      deviceId,
      deviceLockEnabled: store.deviceLockEnabled,
    });
  });

  app.post('/api/access/verify', (req, res) => {
    const token = extractBearer(req);
    const entry = token ? accessTokens.get(token) : undefined;
    const now = Date.now();
    if (!entry || now - entry.lastSeenAt > ACCESS_TOKEN_TTL_MS) {
      if (token) accessTokens.delete(token);
      res.status(401).json({
        ok: false,
        code: 'TOKEN_EXPIRED',
        error: 'Sesi login berakhir. Silakan masuk ulang.',
      });
      return;
    }

    const body = (req.body ?? {}) as Record<string, unknown>;
    const deviceId = normalizeDeviceId(body.deviceId);
    if (deviceId && deviceId !== entry.deviceId) {
      accessTokens.delete(token!);
      res.status(403).json({
        ok: false,
        code: 'DEVICE_MISMATCH',
        error: 'Perangkat tidak cocok dengan sesi login.',
      });
      return;
    }

    const decision = evaluateUserDeviceAccess(entry.username, entry.deviceId);
    if (!decision.allowed) {
      accessTokens.delete(token!);
      res.status(decision.status).json({
        ok: false,
        code: decision.code,
        error: decision.error,
        deviceId: entry.deviceId,
      });
      return;
    }

    entry.lastSeenAt = now;
    const device = store.devices[entry.deviceId];
    if (device) {
      device.lastSeenAt = new Date().toISOString();
    }

    res.json({
      ok: true,
      username: entry.username,
      deviceId: entry.deviceId,
      deviceLockEnabled: store.deviceLockEnabled,
    });
  });

  app.post('/api/access/logout', (req, res) => {
    const token = extractBearer(req);
    if (token) accessTokens.delete(token);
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
    if (store.adminPasswordHash) {
      res.status(403).json({
        ok: false,
        error: 'Password admin sudah dibuat sebelumnya.',
      });
      return;
    }
    const body = (req.body ?? {}) as Record<string, unknown>;
    const password = typeof body.password === 'string' ? body.password : '';
    if (password.length < MIN_ADMIN_PASSWORD_LEN || password.length > MAX_PASSWORD_LEN) {
      res.status(400).json({
        ok: false,
        error: `Password admin minimal ${MIN_ADMIN_PASSWORD_LEN} karakter.`,
      });
      return;
    }

    store.adminPasswordHash = hashPassword(password);
    persistStore();

    const adminToken = crypto.randomBytes(32).toString('hex');
    const now = Date.now();
    adminTokens.set(adminToken, { createdAt: now, lastSeenAt: now });
    res.status(201).json({ ok: true, adminToken });
  });

  app.post('/api/access/admin/login', (req, res) => {
    if (!checkRateLimit(req, 'admin-login')) {
      res.status(429).json({ ok: false, error: 'Terlalu banyak percobaan. Tunggu sebentar.' });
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
    adminTokens.set(adminToken, { createdAt: now, lastSeenAt: now });
    res.json({ ok: true, adminToken });
  });

  app.post('/api/access/admin/logout', (req, res) => {
    const token = extractBearer(req);
    if (token) adminTokens.delete(token);
    res.json({ ok: true });
  });

  app.get('/api/access/admin/overview', requireAdmin, (_req, res) => {
    const users = Object.values(store.users)
      .map(serializeUserPublic)
      .sort((a, b) => a.username.localeCompare(b.username));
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
    res.json({
      ok: true,
      adminSource: getEnvAdminPassword().length > 0 ? 'env' : 'store',
      deviceLockEnabled: store.deviceLockEnabled,
      users,
      devices,
    });
  });

  app.patch('/api/access/admin/config', requireAdmin, (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    if (typeof body.deviceLockEnabled !== 'boolean') {
      res.status(400).json({ ok: false, error: 'Nilai deviceLockEnabled tidak valid.' });
      return;
    }
    store.deviceLockEnabled = body.deviceLockEnabled;
    persistStore();
    res.json({ ok: true, deviceLockEnabled: store.deviceLockEnabled });
  });

  app.post('/api/access/admin/users', requireAdmin, (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const username = normalizeUsername(body.username);
    const password = typeof body.password === 'string' ? body.password : '';
    const enabled = body.enabled !== false;
    const bypassDeviceLock = Boolean(body.bypassDeviceLock);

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
    persistStore();
    res.status(201).json({ ok: true, user: serializeUserPublic(record) });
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
      if (body.password.length < MIN_USER_PASSWORD_LEN || body.password.length > MAX_PASSWORD_LEN) {
        res.status(400).json({
          ok: false,
          error: `Password baru minimal ${MIN_USER_PASSWORD_LEN} karakter.`,
        });
        return;
      }
      user.passwordHash = hashPassword(body.password);
      shouldRevoke = true;
    }
    if (typeof body.enabled === 'boolean') {
      user.enabled = body.enabled;
      if (!body.enabled) shouldRevoke = true;
    }
    if (typeof body.bypassDeviceLock === 'boolean') {
      user.bypassDeviceLock = body.bypassDeviceLock;
    }
    user.updatedAt = new Date().toISOString();
    persistStore();

    if (shouldRevoke) {
      revokeTokensForUser(username);
    }
    res.json({ ok: true, user: serializeUserPublic(user) });
  });

  app.delete('/api/access/admin/users/:username', requireAdmin, (req, res) => {
    const username = normalizeUsername(req.params.username);
    if (!USERNAME_RE.test(username) || !store.users[username]) {
      res.status(404).json({ ok: false, error: 'User tidak ditemukan.' });
      return;
    }
    delete store.users[username];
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
    if (typeof body.status === 'string') {
      if (body.status !== 'pending' && body.status !== 'approved' && body.status !== 'blocked') {
        res.status(400).json({ ok: false, error: 'Status perangkat tidak valid.' });
        return;
      }
      device.status = body.status;
    }
    if (typeof body.boundUsername === 'string') {
      const cleaned = normalizeUsername(body.boundUsername);
      if (cleaned !== '' && !USERNAME_RE.test(cleaned)) {
        res.status(400).json({ ok: false, error: 'Format username ikatan tidak valid.' });
        return;
      }
      device.boundUsername = cleaned;
    }
    if (typeof body.label === 'string') {
      device.label = sanitizeLabel(body.label, device.label);
    }
    device.updatedAt = new Date().toISOString();
    persistStore();

    if (device.status !== 'approved') {
      revokeTokensForDevice(deviceId);
    } else if (device.boundUsername) {
      revokeTokensForDevice(deviceId, device.boundUsername);
    }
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
