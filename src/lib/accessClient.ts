import { DEFAULT_VPS_URL } from './api';

export type AccessDeviceStatus = 'pending' | 'approved' | 'blocked';
export type AccessDevicePlatform = 'android-apk' | 'web';
export type AccessDeviceLockMode = 'auto_first' | 'manual_approve' | 'off';

export interface AccessUserPublic {
  username: string;
  enabled: boolean;
  bypassDeviceLock: boolean;
  createdAt: string;
  updatedAt: string;
  boundDevice?: AccessDeviceRecord | null;
  pendingDevices?: AccessDeviceRecord[];
}

export interface AccessDeviceRecord {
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

export interface AccessStatusResponse {
  ok: boolean;
  adminConfigured: boolean;
  ownerNeedsSetup?: boolean;
  deviceLockEnabled: boolean;
  deviceLockMode?: AccessDeviceLockMode;
}

export interface AccessAdminOverview {
  ok: boolean;
  adminSource: 'env' | 'store';
  deviceLockEnabled: boolean;
  deviceLockMode: AccessDeviceLockMode;
  users: AccessUserPublic[];
  devices: AccessDeviceRecord[];
}

export class AccessApiError extends Error {
  status: number;
  code?: string;
  deviceId?: string;

  constructor(message: string, status: number, code?: string, deviceId?: string) {
    super(message);
    this.name = 'AccessApiError';
    this.status = status;
    this.code = code;
    this.deviceId = deviceId;
  }
}

interface AndroidDeviceBridge {
  getDeviceId?: () => string;
  getDeviceLabel?: () => string;
  isLocalApk?: () => boolean;
  isNativeLocalApk?: () => boolean;
  saveAccessSession?: (rememberToken: string, accessToken: string, username: string, deviceId: string) => boolean;
  getSavedAccessSession?: () => string;
  clearAccessSession?: () => boolean;
}

const DEVICE_ID_STORAGE_KEY = 'migpy_web_device_id_v1';
const LICENSE_URL_STORAGE_KEY = 'migpy_license_server_url_v1';
const VPS_URL_STORAGE_KEY = 'migpy_vps_url_v1';
const REMEMBER_SESSION_STORAGE_KEY = 'migpy_access_remember_v1';
const HEX64_RE = /^[a-f0-9]{64}$/;

interface SavedAccessSessionData {
  rememberToken: string;
  accessToken: string;
  username: string;
  deviceId: string;
}

let inMemoryAccessToken: string | null = null;
let inMemoryRememberToken: string | null = null;
let inMemoryAdminToken: string | null = null;

function getAndroidBridge(): AndroidDeviceBridge | undefined {
  if (typeof window === 'undefined') return undefined;
  return (window as unknown as { MigSockAndroidBridge?: AndroidDeviceBridge }).MigSockAndroidBridge;
}

function readSavedAccessSession(): SavedAccessSessionData | null {
  const bridge = getAndroidBridge();
  try {
    const nativeRaw = bridge?.getSavedAccessSession?.()?.trim() ?? '';
    if (nativeRaw) {
      const parsed = JSON.parse(nativeRaw) as Partial<SavedAccessSessionData>;
      const rememberToken =
        typeof parsed.rememberToken === 'string' && HEX64_RE.test(parsed.rememberToken.trim())
          ? parsed.rememberToken.trim()
          : '';
      const accessToken =
        typeof parsed.accessToken === 'string' && HEX64_RE.test(parsed.accessToken.trim())
          ? parsed.accessToken.trim()
          : '';
      const username = typeof parsed.username === 'string' ? parsed.username.trim().toLowerCase() : '';
      const deviceId = typeof parsed.deviceId === 'string' ? parsed.deviceId.trim().toLowerCase() : '';
      if (rememberToken || accessToken) {
        return { rememberToken, accessToken, username, deviceId };
      }
    }
  } catch {
    // fallback to localStorage
  }

  try {
    const raw = localStorage.getItem(REMEMBER_SESSION_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<SavedAccessSessionData>;
    const rememberToken =
      typeof parsed.rememberToken === 'string' && HEX64_RE.test(parsed.rememberToken.trim())
        ? parsed.rememberToken.trim()
        : '';
    const accessToken =
      typeof parsed.accessToken === 'string' && HEX64_RE.test(parsed.accessToken.trim())
        ? parsed.accessToken.trim()
        : '';
    const username = typeof parsed.username === 'string' ? parsed.username.trim().toLowerCase() : '';
    const deviceId = typeof parsed.deviceId === 'string' ? parsed.deviceId.trim().toLowerCase() : '';
    if (!rememberToken && !accessToken) return null;
    return { rememberToken, accessToken, username, deviceId };
  } catch {
    return null;
  }
}

function writeSavedAccessSession(data: {
  rememberToken?: string | null;
  accessToken?: string | null;
  username: string;
  deviceId: string;
}): void {
  const prev = readSavedAccessSession();
  const nextRemember =
    typeof data.rememberToken === 'string' && HEX64_RE.test(data.rememberToken.trim())
      ? data.rememberToken.trim()
      : inMemoryRememberToken && HEX64_RE.test(inMemoryRememberToken)
        ? inMemoryRememberToken
        : prev?.rememberToken ?? '';
  const nextAccess =
    typeof data.accessToken === 'string' && HEX64_RE.test(data.accessToken.trim())
      ? data.accessToken.trim()
      : inMemoryAccessToken && HEX64_RE.test(inMemoryAccessToken)
        ? inMemoryAccessToken
        : prev?.accessToken ?? '';
  const username = data.username.trim().toLowerCase();
  const deviceId = data.deviceId.trim().toLowerCase();
  inMemoryRememberToken = nextRemember || null;
  if (nextAccess) inMemoryAccessToken = nextAccess;

  const bridge = getAndroidBridge();
  try {
    bridge?.saveAccessSession?.(nextRemember, nextAccess, username, deviceId);
  } catch {
    // ignore native bridge error
  }
  try {
    if (nextRemember || nextAccess) {
      localStorage.setItem(
        REMEMBER_SESSION_STORAGE_KEY,
        JSON.stringify({ rememberToken: nextRemember, accessToken: nextAccess, username, deviceId })
      );
    }
  } catch {
    // ignore storage quota errors
  }
}

function clearSavedAccessSession(): void {
  inMemoryAccessToken = null;
  inMemoryRememberToken = null;
  inMemoryAdminToken = null;
  const bridge = getAndroidBridge();
  try {
    bridge?.clearAccessSession?.();
  } catch {
    // ignore
  }
  try {
    localStorage.removeItem(REMEMBER_SESSION_STORAGE_KEY);
  } catch {
    // ignore
  }
}

function normalizeOrigin(raw: string | null | undefined): string | null {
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

function generateWebDeviceId(): string {
  const bytes = new Uint8Array(12);
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i++) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `web-${hex}`;
}

export function getClientDeviceInfo(): {
  deviceId: string;
  deviceLabel: string;
  platform: AccessDevicePlatform;
} {
  const bridge = getAndroidBridge();
  try {
    const androidId = bridge?.getDeviceId?.()?.trim().toLowerCase() ?? '';
    if (/^[a-z0-9_-]{8,64}$/.test(androidId)) {
      const label = bridge?.getDeviceLabel?.()?.trim().slice(0, 120) || 'Android APK';
      return { deviceId: androidId, deviceLabel: label, platform: 'android-apk' };
    }
  } catch {
    // fallback to web device id
  }

  let webId = '';
  try {
    const saved = localStorage.getItem(DEVICE_ID_STORAGE_KEY)?.trim().toLowerCase() ?? '';
    if (/^[a-z0-9_-]{8,64}$/.test(saved)) {
      webId = saved;
    }
  } catch {
    // ignore
  }
  if (!webId) {
    webId = generateWebDeviceId();
    try {
      localStorage.setItem(DEVICE_ID_STORAGE_KEY, webId);
    } catch {
      // ignore
    }
  }

  const ua = typeof navigator !== 'undefined' ? navigator.userAgent : '';
  let label = 'Web Browser';
  if (/Android/i.test(ua)) label = 'Web · Android';
  else if (/iPhone|iPad|iPod/i.test(ua)) label = 'Web · iOS';
  else if (/Windows/i.test(ua)) label = 'Web · Windows';
  else if (/Mac OS X|Macintosh/i.test(ua)) label = 'Web · macOS';
  else if (/Linux/i.test(ua)) label = 'Web · Linux';

  return { deviceId: webId, deviceLabel: label, platform: 'web' };
}

export function getCustomLicenseServerUrl(): string {
  try {
    return normalizeOrigin(localStorage.getItem(LICENSE_URL_STORAGE_KEY)) ?? '';
  } catch {
    return '';
  }
}

export function setCustomLicenseServerUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    try {
      localStorage.removeItem(LICENSE_URL_STORAGE_KEY);
    } catch {
      // ignore
    }
    return '';
  }
  const normalized = normalizeOrigin(trimmed);
  if (!normalized) {
    throw new Error('URL server lisensi tidak valid. Contoh: http://43.128.92.248:3005');
  }
  try {
    localStorage.setItem(LICENSE_URL_STORAGE_KEY, normalized);
  } catch {
    // ignore
  }
  return normalized;
}

export function resolveLicenseServerUrl(): string {
  const custom = getCustomLicenseServerUrl();
  if (custom) return custom;

  const bridge = getAndroidBridge();
  const isEmbeddedApk =
    bridge?.isLocalApk?.() === true ||
    (typeof window !== 'undefined' && window.location.search.includes('apk_local=1'));

  if (isEmbeddedApk) {
    try {
      const savedVps = normalizeOrigin(localStorage.getItem(VPS_URL_STORAGE_KEY));
      if (savedVps) return savedVps;
    } catch {
      // ignore
    }
    return DEFAULT_VPS_URL;
  }

  if (typeof window !== 'undefined' && window.location?.origin) {
    return window.location.origin;
  }
  return DEFAULT_VPS_URL;
}

function buildUrl(path: string): string {
  const base = resolveLicenseServerUrl();
  if (typeof window !== 'undefined' && base === window.location.origin) {
    return path;
  }
  return `${base}${path}`;
}

async function requestAccessJson<T>(
  path: string,
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
  body?: unknown,
  token?: string | null,
  includeAccessHeaders = false
): Promise<T> {
  const headers: Record<string, string> = {
    'X-Requested-With': 'XMLHttpRequest',
  };
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
  }
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }
  if (includeAccessHeaders && inMemoryAccessToken) {
    headers['X-Access-Token'] = inMemoryAccessToken;
    headers['X-Device-Id'] = getClientDeviceInfo().deviceId;
  }

  const targetUrl = buildUrl(path);
  const isSameOrigin = targetUrl.startsWith('/');

  let res: Response;
  try {
    res = await fetch(targetUrl, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      cache: 'no-store',
      credentials: isSameOrigin ? 'include' : 'omit',
    });
  } catch {
    throw new AccessApiError(
      'Tidak dapat terhubung ke server lisensi. Pastikan server aktif dan URL benar.',
      0,
      'NETWORK_ERROR'
    );
  }

  let data: Record<string, unknown> = {};
  try {
    data = (await res.json()) as Record<string, unknown>;
  } catch {
    // non-json response
  }

  if (!res.ok || data.ok === false) {
    const msg =
      typeof data.error === 'string' && data.error.trim().length > 0
        ? data.error
        : `Permintaan gagal (HTTP ${res.status})`;
    throw new AccessApiError(
      msg,
      res.status,
      typeof data.code === 'string' ? data.code : undefined,
      typeof data.deviceId === 'string' ? data.deviceId : undefined
    );
  }
  return data as T;
}

export function getInMemoryAccessToken(): string | null {
  return inMemoryAccessToken;
}

export function getInMemoryAdminToken(): string | null {
  return inMemoryAdminToken;
}

export async function fetchAccessStatus(): Promise<AccessStatusResponse> {
  return requestAccessJson<AccessStatusResponse>('/api/access/status', 'GET');
}

export async function loginWithAccessCredentials(
  username: string,
  password: string
): Promise<{ username: string; deviceId: string; deviceLockEnabled: boolean }> {
  const info = getClientDeviceInfo();
  const prevSaved = readSavedAccessSession();
  const data = await requestAccessJson<{
    ok: true;
    accessToken: string;
    rememberToken?: string;
    username: string;
    deviceId: string;
    deviceLockEnabled: boolean;
  }>('/api/access/login', 'POST', {
    username,
    password,
    deviceId: info.deviceId,
    deviceLabel: info.deviceLabel,
    platform: info.platform,
    rememberToken: inMemoryRememberToken || prevSaved?.rememberToken || undefined,
  });
  inMemoryAccessToken = data.accessToken;
  writeSavedAccessSession({
    rememberToken: data.rememberToken,
    accessToken: data.accessToken,
    username: data.username,
    deviceId: data.deviceId,
  });
  return {
    username: data.username,
    deviceId: data.deviceId,
    deviceLockEnabled: data.deviceLockEnabled,
  };
}

export async function restoreAccessSession(): Promise<{
  username: string;
  deviceId: string;
  deviceLockEnabled: boolean;
}> {
  const info = getClientDeviceInfo();
  const saved = readSavedAccessSession();
  const matchesDevice =
    Boolean(saved) &&
    (!saved!.deviceId || saved!.deviceId === 'owner-initial-device' || saved!.deviceId === info.deviceId);
  const candidateAccessToken =
    inMemoryAccessToken || (matchesDevice && saved?.accessToken ? saved.accessToken : null);
  const candidateRememberToken =
    inMemoryRememberToken || (matchesDevice && saved?.rememberToken ? saved.rememberToken : '');

  if (candidateAccessToken && !inMemoryAccessToken) {
    inMemoryAccessToken = candidateAccessToken;
  }
  if (candidateRememberToken && !inMemoryRememberToken) {
    inMemoryRememberToken = candidateRememberToken;
  }

  try {
    const data = await requestAccessJson<{
      ok: true;
      accessToken?: string;
      rememberToken?: string;
      username: string;
      deviceId: string;
      deviceLockEnabled: boolean;
    }>(
      '/api/access/verify',
      'POST',
      {
        deviceId: info.deviceId,
        rememberToken: candidateRememberToken || undefined,
      },
      candidateAccessToken
    );
    const finalAccessToken =
      typeof data.accessToken === 'string' && data.accessToken.length > 0
        ? data.accessToken
        : candidateAccessToken;
    if (finalAccessToken) {
      inMemoryAccessToken = finalAccessToken;
    }
    writeSavedAccessSession({
      rememberToken: data.rememberToken || candidateRememberToken,
      accessToken: finalAccessToken,
      username: data.username,
      deviceId: data.deviceId,
    });
    return {
      username: data.username,
      deviceId: data.deviceId,
      deviceLockEnabled: data.deviceLockEnabled,
    };
  } catch (err) {
    if (err instanceof AccessApiError && (err.status === 401 || err.status === 403)) {
      clearSavedAccessSession();
      throw err;
    }
    // Temporary offline/network failure (e.g. switching to FLOOD localhost mode while VPS is unreachable):
    // preserve prior verified session for this exact device until server can be reached again.
    if (
      err instanceof AccessApiError &&
      err.status === 0 &&
      matchesDevice &&
      saved?.username &&
      (saved.rememberToken || saved.accessToken)
    ) {
      return {
        username: saved.username,
        deviceId: info.deviceId,
        deviceLockEnabled: true,
      };
    }
    throw err;
  }
}

export async function verifyAccessSession(): Promise<{
  username: string;
  deviceId: string;
  deviceLockEnabled: boolean;
}> {
  return restoreAccessSession();
}

export async function logoutAccessSession(): Promise<void> {
  const token = inMemoryAccessToken;
  const adminToken = inMemoryAdminToken;
  const saved = readSavedAccessSession();
  const rememberToken = inMemoryRememberToken || saved?.rememberToken || '';
  clearSavedAccessSession();
  if (adminToken) {
    try {
      await requestAccessJson('/api/access/admin/logout', 'POST', undefined, adminToken);
    } catch {
      // ignore
    }
  }
  try {
    await requestAccessJson(
      '/api/access/logout',
      'POST',
      rememberToken ? { rememberToken } : undefined,
      token
    );
  } catch {
    // ignore logout errors
  }
}

export async function setupFirstAdminPassword(password: string): Promise<{
  username: string;
  deviceId: string;
}> {
  const info = getClientDeviceInfo();
  const data = await requestAccessJson<{
    ok: true;
    accessToken: string;
    rememberToken?: string;
    adminToken: string;
    username: string;
    deviceId: string;
  }>('/api/access/admin/setup', 'POST', {
    password,
    deviceId: info.deviceId,
    deviceLabel: info.deviceLabel,
    platform: info.platform,
  });
  inMemoryAccessToken = data.accessToken;
  inMemoryAdminToken = data.adminToken;
  writeSavedAccessSession({
    rememberToken: data.rememberToken,
    accessToken: data.accessToken,
    username: data.username,
    deviceId: data.deviceId,
  });
  return { username: data.username, deviceId: data.deviceId };
}

export async function loginAdminPanel(password: string): Promise<void> {
  const data = await requestAccessJson<{ ok: true; adminToken: string }>(
    '/api/access/admin/login',
    'POST',
    { password },
    undefined,
    true
  );
  inMemoryAdminToken = data.adminToken;
}

export async function logoutAdminPanel(): Promise<void> {
  const token = inMemoryAdminToken;
  inMemoryAdminToken = null;
  if (!token) return;
  try {
    await requestAccessJson('/api/access/admin/logout', 'POST', undefined, token);
  } catch {
    // ignore
  }
}

export async function fetchAdminOverview(): Promise<AccessAdminOverview> {
  return requestAccessJson<AccessAdminOverview>(
    '/api/access/admin/overview',
    'GET',
    undefined,
    inMemoryAdminToken,
    true
  );
}

export async function updateDeviceLockMode(
  mode: AccessDeviceLockMode
): Promise<{ deviceLockEnabled: boolean; deviceLockMode: AccessDeviceLockMode }> {
  const data = await requestAccessJson<{
    ok: true;
    deviceLockEnabled: boolean;
    deviceLockMode: AccessDeviceLockMode;
  }>(
    '/api/access/admin/config',
    'PATCH',
    { deviceLockMode: mode },
    inMemoryAdminToken,
    true
  );
  return {
    deviceLockEnabled: data.deviceLockEnabled,
    deviceLockMode: data.deviceLockMode,
  };
}

export async function createAccessUser(payload: {
  username: string;
  password: string;
  enabled: boolean;
  bypassDeviceLock: boolean;
  deviceId?: string;
}): Promise<AccessUserPublic> {
  const data = await requestAccessJson<{ ok: true; user: AccessUserPublic }>(
    '/api/access/admin/users',
    'POST',
    payload,
    inMemoryAdminToken,
    true
  );
  return data.user;
}

export async function updateAccessUser(
  username: string,
  payload: { password?: string; enabled?: boolean; bypassDeviceLock?: boolean }
): Promise<AccessUserPublic> {
  const data = await requestAccessJson<{ ok: true; user: AccessUserPublic }>(
    `/api/access/admin/users/${encodeURIComponent(username)}`,
    'PATCH',
    payload,
    inMemoryAdminToken,
    true
  );
  return data.user;
}

export async function resetUserDevice(username: string): Promise<number> {
  const data = await requestAccessJson<{ ok: true; username: string; removedCount: number }>(
    `/api/access/admin/users/${encodeURIComponent(username)}/reset-device`,
    'POST',
    undefined,
    inMemoryAdminToken,
    true
  );
  return data.removedCount;
}

export async function deleteAccessUser(username: string): Promise<void> {
  await requestAccessJson(
    `/api/access/admin/users/${encodeURIComponent(username)}`,
    'DELETE',
    undefined,
    inMemoryAdminToken,
    true
  );
}

export async function updateAccessDevice(
  deviceId: string,
  payload: {
    status?: AccessDeviceStatus;
    boundUsername?: string;
    label?: string;
    replacePrevious?: boolean;
  }
): Promise<AccessDeviceRecord> {
  const data = await requestAccessJson<{ ok: true; device: AccessDeviceRecord }>(
    `/api/access/admin/devices/${encodeURIComponent(deviceId)}`,
    'PATCH',
    payload,
    inMemoryAdminToken,
    true
  );
  return data.device;
}

export async function deleteAccessDevice(deviceId: string): Promise<void> {
  await requestAccessJson(
    `/api/access/admin/devices/${encodeURIComponent(deviceId)}`,
    'DELETE',
    undefined,
    inMemoryAdminToken,
    true
  );
}
