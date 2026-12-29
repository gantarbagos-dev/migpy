import React, { Suspense, lazy, memo, useCallback, useEffect, useRef, useState } from 'react';
import {
  Check,
  Flame,
  Lock,
  Settings,
  ShieldCheck,
  Swords,
  TrendingUp,
} from 'lucide-react';
import type { UiThemeId } from './types';
import { UI_THEMES, type UiThemeTokens } from './lib/themes';
import {
  apiRequest,
  probeLocalBackend,
  setAccessAuthHeadersProvider,
  subscribeAccessRevoked,
  subscribeFeatureUnlock,
  useMigPyEngine,
  type ConnectionMode,
} from './lib/api';
import { SettingView, type AccountSlotDraft } from './components/SettingView';
import { OfflineIndicator } from './components/OfflineIndicator';

const DuelView = lazy(() =>
  import('./components/DuelView').then((m) => ({ default: m.DuelView }))
);
const FloodView = lazy(() =>
  import('./components/FloodView').then((m) => ({ default: m.FloodView }))
);
const FlatView = lazy(() =>
  import('./components/FlatView').then((m) => ({ default: m.FlatView }))
);
const GuardView = lazy(() =>
  import('./components/GuardView').then((m) => ({ default: m.GuardView }))
);
import {
  AccessGateScreen,
  AdminPanelModal,
  type BlockedAccessNotice,
} from './components/AccessGate';
import {
  AccessApiError,
  getClientDeviceInfo,
  getInMemoryAccessToken,
  logoutAccessSession,
  restoreAccessSession,
  verifyAccessSession,
} from './lib/accessClient';

setAccessAuthHeadersProvider(() => {
  const token = getInMemoryAccessToken();
  if (!token) return null;
  return { token, deviceId: getClientDeviceInfo().deviceId };
});

type MainTab = 'setting' | 'duel' | 'flood' | 'guard' | 'flat';

const NAV_ITEMS: Array<{
  id: MainTab;
  label: string;
  Icon: React.ComponentType<{ className?: string }>;
}> = [
  { id: 'setting', label: 'SETTING', Icon: Settings },
  { id: 'duel', label: 'DUEL', Icon: Swords },
  { id: 'flood', label: 'FLOOD', Icon: Flame },
  { id: 'guard', label: 'GUARD', Icon: ShieldCheck },
  { id: 'flat', label: 'FLAT', Icon: TrendingUp },
];

const TabFreezeGate = memo<{ active: boolean; children: React.ReactNode }>(
  ({ children }) => <>{children}</>,
  (prev, next) => !prev.active && !next.active
);

const MAX_LOGIN_SLOTS = 10;
const LOCKED_TABS: ReadonlySet<MainTab> = new Set<MainTab>(['guard']);

function clampSlotsToMaxTen(raw: Array<Partial<AccountSlotDraft>>): AccountSlotDraft[] {
  return Array.from({ length: MAX_LOGIN_SLOTS }, (_, idx) => {
    const item = raw[idx];
    return {
      slotIndex: idx + 1,
      username: typeof item?.username === 'string' ? item.username : '',
      password: typeof item?.password === 'string' ? item.password : '',
      invisible: Boolean(item?.invisible),
    };
  });
}

function normalizeSlotsDynamic(raw: Array<Partial<AccountSlotDraft>>): AccountSlotDraft[] {
  const len = Math.max(MAX_LOGIN_SLOTS, raw.length);
  return Array.from({ length: len }, (_, idx) => {
    const item = raw[idx];
    return {
      slotIndex: idx + 1,
      username: typeof item?.username === 'string' ? item.username : '',
      password: typeof item?.password === 'string' ? item.password : '',
      invisible: Boolean(item?.invisible),
    };
  });
}

function createDefaultSlots(): AccountSlotDraft[] {
  try {
    const saved = localStorage.getItem('migpy_active_slots_v1');
    if (saved) {
      const parsed = JSON.parse(saved) as Array<Partial<AccountSlotDraft>>;
      if (Array.isArray(parsed) && parsed.length > 0) {
        return clampSlotsToMaxTen(parsed);
      }
    }
  } catch {
    // ignore
  }
  return clampSlotsToMaxTen([]);
}

interface PinLockCardProps {
  theme: UiThemeTokens;
  tabLabel: 'FLOOD' | 'GUARD';
  onUnlocked: () => void;
  onNotify: (type: 'success' | 'error', message: string) => void;
}

const PinLockCard: React.FC<PinLockCardProps> = memo(({ theme, tabLabel, onUnlocked, onNotify }) => {
  const [pin, setPin] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const clean = pin.trim();
    if (!clean) {
      setErrorMsg('Masukkan PIN terlebih dahulu.');
      return;
    }
    setSubmitting(true);
    setErrorMsg(null);
    try {
      await apiRequest('/api/lock/unlock', 'POST', { pin: clean });
      setPin('');
      onUnlocked();
      onNotify('success', `Tab ${tabLabel} berhasil dibuka.`);
    } catch (err) {
      const msg = (err as Error).message || 'PIN salah.';
      setErrorMsg(msg);
      onNotify('error', msg);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <section
      className={`mx-auto max-w-sm rounded-xl border p-5 text-center space-y-4 ${theme.cardBg} ${theme.cardBorder}`}
    >
      <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-xl border border-amber-500/30 bg-amber-500/10 text-amber-400">
        <Lock className="h-5 w-5" />
      </div>
      <div className="space-y-1">
        <h2 className="text-sm font-extrabold uppercase tracking-wider">
          Tab {tabLabel} Terkunci
        </h2>
        <p className={`text-xs ${theme.textMuted}`}>
          Masukkan PIN untuk membuka dan menggunakan fitur {tabLabel}.
        </p>
      </div>
      <form onSubmit={(e) => void handleSubmit(e)} className="space-y-2.5">
        <input
          type="password"
          inputMode="numeric"
          autoComplete="off"
          maxLength={12}
          aria-label={`PIN buka kunci tab ${tabLabel}`}
          value={pin}
          onChange={(e) => {
            setPin(e.target.value.replace(/[^\d]/g, ''));
            if (errorMsg) setErrorMsg(null);
          }}
          className={`h-10 w-full rounded-xl border px-3 text-center font-mono text-base font-bold tracking-[0.35em] outline-none focus:border-[#D6F943] ${theme.inputBg} ${theme.inputBorder}`}
        />
        {errorMsg && (
          <p className="text-xs font-medium text-rose-400">{errorMsg}</p>
        )}
        <button
          type="submit"
          disabled={submitting}
          className={`flex h-10 w-full items-center justify-center gap-2 rounded-xl text-xs font-extrabold uppercase tracking-wider disabled:opacity-50 ${theme.limeBtn}`}
        >
          <Lock className="h-3.5 w-3.5" />
          <span>{submitting ? 'MEMERIKSA...' : 'BUKA KUNCI'}</span>
        </button>
      </form>
    </section>
  );
});

export default function App() {
  const [accessUser, setAccessUser] = useState<{ username: string; deviceId: string } | null>(null);
  const [restoringSession, setRestoringSession] = useState<boolean>(true);
  const [accessNotice, setAccessNotice] = useState<BlockedAccessNotice | null>(null);
  const [showAdminModal, setShowAdminModal] = useState<boolean>(false);
  const {
    snapshot,
    bridgeConnected,
    connectionMode,
    connectionError,
    setConnectionMode,
    retryConnectionNow,
  } = useMigPyEngine(Boolean(accessUser));
  const [activeTab, setActiveTab] = useState<MainTab>(() => {
    try {
      const saved = localStorage.getItem('migpy_active_tab_v1') as MainTab | null;
      if (saved === 'setting' || saved === 'duel' || saved === 'flood' || saved === 'guard' || saved === 'flat') {
        return saved;
      }
    } catch {
      // ignore
    }
    return 'setting';
  });
  const [visitedTabs, setVisitedTabs] = useState<Partial<Record<MainTab, boolean>>>(() => ({
    setting: true,
    duel: (() => { try { return localStorage.getItem('migpy_active_tab_v1') === 'duel'; } catch { return false; } })(),
    flood: (() => { try { return localStorage.getItem('migpy_active_tab_v1') === 'flood'; } catch { return false; } })(),
    guard: (() => { try { return localStorage.getItem('migpy_active_tab_v1') === 'guard'; } catch { return false; } })(),
    flat: (() => { try { return localStorage.getItem('migpy_active_tab_v1') === 'flat'; } catch { return false; } })(),
  }));
  const handleSelectTab = useCallback((id: MainTab) => {
    setActiveTab(id);
    setVisitedTabs((prev) => (prev[id] ? prev : { ...prev, [id]: true }));
    try {
      localStorage.setItem('migpy_active_tab_v1', id);
    } catch {
      // ignore
    }
  }, []);
  const [themeId, setThemeId] = useState<UiThemeId>(() => {
    const saved = localStorage.getItem('migpy_ui_theme') as UiThemeId | null;
    return saved && UI_THEMES[saved] ? saved : 'midnight';
  });
  const [slots, setSlots] = useState<AccountSlotDraft[]>(createDefaultSlots);
  const [roomInput, setRoomInput] = useState<string>(() => {
    try {
      return localStorage.getItem('migpy_duel_room_v1') || '';
    } catch {
      return '';
    }
  });
  const [floodRoomInput, setFloodRoomInput] = useState<string>(() => {
    try {
      return localStorage.getItem('migpy_flood_room_v1') || '';
    } catch {
      return '';
    }
  });
  useEffect(() => {
    try {
      localStorage.setItem('migpy_duel_room_v1', roomInput);
    } catch {
      // ignore
    }
  }, [roomInput]);
  useEffect(() => {
    try {
      localStorage.setItem('migpy_flood_room_v1', floodRoomInput);
    } catch {
      // ignore
    }
  }, [floodRoomInput]);
  const [featureUnlocked, setFeatureUnlocked] = useState<boolean>(false);
  const [slotMode, setSlotMode] = useState<'duel' | 'flood'>(() => {
    try {
      return localStorage.getItem('migpy_slot_mode_v1') === 'flood' ? 'flood' : 'duel';
    } catch {
      return 'duel';
    }
  });
  const [showModeModal, setShowModeModal] = useState<boolean>(() => {
    if (typeof window === 'undefined') return true;
    return !window.location.search.includes('mode_selected=1');
  });
  const [localBackendReady, setLocalBackendReady] = useState<boolean | null>(null);

  const theme = UI_THEMES[themeId];

  useEffect(() => {
    document.documentElement.classList.toggle('dark', theme.isDark);
    document.documentElement.style.colorScheme = theme.isDark ? 'dark' : 'light';
    document.body.style.backgroundColor = theme.bodyBgHex;
    document.body.style.color = theme.bodyTextHex;
    const metaTheme = document.querySelector('meta[name="theme-color"]');
    if (metaTheme) {
      metaTheme.setAttribute('content', theme.bodyBgHex);
    }
  }, [theme]);

  useEffect(() => {
    if (!showModeModal) return;
    let alive = true;
    setLocalBackendReady(null);
    void probeLocalBackend().then((ok) => {
      if (alive) setLocalBackendReady(ok);
    });
    return () => {
      alive = false;
    };
  }, [showModeModal]);

  const handleSelectMode = useCallback(
    (mode: ConnectionMode) => {
      setConnectionMode(mode);
      setShowModeModal(false);
    },
    [setConnectionMode]
  );

  useEffect(() => {
    return subscribeFeatureUnlock((unlocked) => {
      setFeatureUnlocked(unlocked);
    });
  }, []);

  useEffect(() => {
    let alive = true;
    void restoreAccessSession()
      .then((info) => {
        if (!alive) return;
        setAccessUser({ username: info.username, deviceId: info.deviceId });
        setAccessNotice(null);
      })
      .catch((err) => {
        if (!alive) return;
        if (
          err instanceof AccessApiError &&
          (err.status === 401 || err.status === 403) &&
          (err.code === 'DEVICE_PENDING' ||
            err.code === 'DEVICE_BLOCKED' ||
            err.code === 'DEVICE_BOUND_OTHER' ||
            err.code === 'USER_BOUND_OTHER_DEVICE' ||
            err.code === 'USER_DISABLED' ||
            err.code === 'USER_REMOVED')
        ) {
          setAccessNotice({
            code: err.code,
            message: err.message,
            deviceId: err.deviceId || getClientDeviceInfo().deviceId,
          });
        }
      })
      .finally(() => {
        if (alive) setRestoringSession(false);
      });
    return () => {
      alive = false;
    };
  }, []);

  useEffect(() => {
    return subscribeAccessRevoked(({ code, message, deviceId }) => {
      if (code === 'TOKEN_EXPIRED' || code === 'ACCESS_TOKEN_REQUIRED') {
        void restoreAccessSession()
          .then((info) => {
            setAccessUser({ username: info.username, deviceId: info.deviceId });
            setAccessNotice(null);
          })
          .catch(() => {
            void logoutAccessSession();
            setAccessUser(null);
            setShowAdminModal(false);
            setAccessNotice(null);
          });
        return;
      }
      void logoutAccessSession();
      setAccessUser(null);
      setShowAdminModal(false);
      if (
        code === 'DEVICE_PENDING' ||
        code === 'DEVICE_BLOCKED' ||
        code === 'DEVICE_BOUND_OTHER' ||
        code === 'USER_BOUND_OTHER_DEVICE' ||
        code === 'USER_DISABLED' ||
        code === 'USER_REMOVED'
      ) {
        setAccessNotice({
          code,
          message,
          deviceId: deviceId || getClientDeviceInfo().deviceId,
        });
      } else {
        setAccessNotice(null);
      }
    });
  }, []);

  useEffect(() => {
    if (!accessUser) return;
    let alive = true;
    const checkNow = () => {
      void verifyAccessSession().catch((err) => {
        if (!alive) return;
        if (err instanceof AccessApiError && (err.status === 401 || err.status === 403)) {
          void logoutAccessSession();
          setAccessUser(null);
          setShowAdminModal(false);
          if (
            err.code === 'DEVICE_PENDING' ||
            err.code === 'DEVICE_BLOCKED' ||
            err.code === 'DEVICE_BOUND_OTHER' ||
            err.code === 'USER_BOUND_OTHER_DEVICE' ||
            err.code === 'USER_DISABLED' ||
            err.code === 'USER_REMOVED'
          ) {
            setAccessNotice({
              code: err.code,
              message: err.message,
              deviceId: err.deviceId || accessUser.deviceId,
            });
          } else {
            setAccessNotice(null);
          }
        }
      });
    };
    const interval = setInterval(checkNow, 10_000);
    window.addEventListener('focus', checkNow);
    return () => {
      alive = false;
      clearInterval(interval);
      window.removeEventListener('focus', checkNow);
    };
  }, [accessUser]);

  const handleLogoutAccess = useCallback(() => {
    void logoutAccessSession().finally(() => {
      setAccessUser(null);
      setAccessNotice(null);
      setShowAdminModal(false);
    });
  }, []);

  useEffect(() => {
    if (theme.isDark) {
      document.documentElement.classList.add('dark');
    } else {
      document.documentElement.classList.remove('dark');
    }
  }, [theme.isDark]);

  const slotPersistTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (slotPersistTimerRef.current) {
        clearTimeout(slotPersistTimerRef.current);
        slotPersistTimerRef.current = null;
      }
    };
  }, []);

  const allowExtraSlots = connectionMode === 'localhost' && slotMode === 'flood';
  const featureUnlockedRef = useRef<boolean>(false);
  featureUnlockedRef.current = featureUnlocked;
  const allowExtraSlotsRef = useRef<boolean>(allowExtraSlots);
  allowExtraSlotsRef.current = allowExtraSlots;

  const handleFeaturesUnlocked = useCallback(() => {
    featureUnlockedRef.current = true;
    setFeatureUnlocked(true);
  }, []);

  const persistSlotsIfEnabled = useCallback((nextSlots: AccountSlotDraft[]) => {
    if (localStorage.getItem('migpy_device_lock') === '1') {
      if (slotPersistTimerRef.current) {
        clearTimeout(slotPersistTimerRef.current);
      }
      slotPersistTimerRef.current = setTimeout(() => {
        slotPersistTimerRef.current = null;
        try {
          localStorage.setItem('migpy_active_slots_v1', JSON.stringify(nextSlots));
        } catch {
          // ignore quota errors
        }
      }, 250);
    }
  }, []);

  const handleChangeSlotMode = useCallback((nextMode: 'duel' | 'flood') => {
    const effectiveMode = connectionMode === 'localhost' ? nextMode : 'duel';
    setSlotMode(effectiveMode);
    allowExtraSlotsRef.current = effectiveMode === 'flood';
    try {
      localStorage.setItem('migpy_slot_mode_v1', effectiveMode);
    } catch {
      // ignore
    }
    if (effectiveMode === 'duel') {
      setSlots((prev) => {
        if (prev.length <= MAX_LOGIN_SLOTS) return prev;
        const clamped = clampSlotsToMaxTen(prev);
        persistSlotsIfEnabled(clamped);
        return clamped;
      });
    }
  }, [connectionMode, persistSlotsIfEnabled]);

  useEffect(() => {
    if (!allowExtraSlots) {
      setSlots((prev) => {
        if (prev.length <= MAX_LOGIN_SLOTS) return prev;
        const clamped = clampSlotsToMaxTen(prev);
        persistSlotsIfEnabled(clamped);
        return clamped;
      });
    }
  }, [allowExtraSlots, persistSlotsIfEnabled]);

  const handleChangeSlots = useCallback((next: AccountSlotDraft[]) => {
    const normalized = allowExtraSlotsRef.current
      ? normalizeSlotsDynamic(next)
      : clampSlotsToMaxTen(next);
    setSlots(normalized);
    persistSlotsIfEnabled(normalized);
  }, [persistSlotsIfEnabled]);

  const handleChangeTheme = useCallback((next: UiThemeId) => {
    setThemeId(next);
    localStorage.setItem('migpy_ui_theme', next);
  }, []);

  const notify = useCallback((_type: 'success' | 'error', _message: string) => {
    // Penjelasan toast saat tombol ditekan dinonaktifkan
  }, []);

  const handleLockFeatures = useCallback(async () => {
    try {
      await apiRequest('/api/lock/lock', 'POST');
    } catch {
      // still lock locally
    }
    featureUnlockedRef.current = false;
    setFeatureUnlocked(false);
    if (!allowExtraSlotsRef.current) {
      setSlots((prev) => {
        if (prev.length <= MAX_LOGIN_SLOTS) return prev;
        const clamped = clampSlotsToMaxTen(prev);
        persistSlotsIfEnabled(clamped);
        return clamped;
      });
    }
  }, [persistSlotsIfEnabled]);

  const isLocalMode = connectionMode === 'localhost';
  const visibleNavItems = isLocalMode
    ? NAV_ITEMS.filter((item) => item.id === 'setting' || item.id === 'flood')
    : NAV_ITEMS.filter((item) => item.id !== 'flood');

  useEffect(() => {
    const targetSlotMode = isLocalMode ? 'flood' : 'duel';
    if (slotMode !== targetSlotMode) {
      handleChangeSlotMode(targetSlotMode);
    }
    if (isLocalMode && activeTab !== 'setting' && activeTab !== 'flood') {
      setActiveTab('setting');
    } else if (!isLocalMode && activeTab === 'flood') {
      setActiveTab('setting');
    }
  }, [isLocalMode, activeTab, slotMode, handleChangeSlotMode]);

  if (!accessUser) {
    if (restoringSession) {
      return (
        <div className={`min-h-screen flex flex-col items-center justify-center p-4 ${theme.pageBg}`}>
          <div className={`flex flex-col items-center gap-3 rounded-2xl border px-6 py-5 ${theme.cardBg} ${theme.cardBorder}`}>
            <div className="h-7 w-7 animate-spin rounded-full border-2 border-current border-t-transparent opacity-75" />
            <p className={`text-xs font-bold uppercase tracking-wider ${theme.textMuted}`}>
              Memeriksa sesi login...
            </p>
          </div>
          <OfflineIndicator />
        </div>
      );
    }
    return (
      <>
        <AccessGateScreen
          theme={theme}
          notice={accessNotice}
          onClearNotice={() => setAccessNotice(null)}
          onAuthenticated={(info) => {
            setAccessUser(info);
            setAccessNotice(null);
          }}
        />
        <OfflineIndicator />
      </>
    );
  }

  return (
    <div className={`min-h-screen flex flex-col ${theme.pageBg}`}>
      <div className="mx-auto w-full max-w-5xl flex-1 px-3 py-2 sm:px-4 sm:py-3 space-y-3">
        {/* Top Tab Switcher Bar */}
        <header
          className={`sticky top-2 z-30 rounded-xl border p-1 ${theme.tabBarBg}`}
        >
          <nav
            aria-label="Navigasi utama"
            className={`grid gap-1 ${isLocalMode ? 'grid-cols-2' : 'grid-cols-4'}`}
          >
            {visibleNavItems.map(({ id, label, Icon }) => {
              const active = activeTab === id;
              const isLocked = LOCKED_TABS.has(id) && !featureUnlocked;
              return (
                <button
                  key={id}
                  type="button"
                  onClick={() => handleSelectTab(id)}
                  className={`flex h-9 items-center justify-center gap-1 sm:gap-1.5 rounded-lg px-1.5 sm:px-2.5 text-[11px] sm:text-sm font-bold uppercase tracking-wide whitespace-nowrap transition-colors ${
                    active ? theme.limeBtn : theme.tabInactive
                  }`}
                >
                  {isLocked ? (
                    <Lock className="h-3.5 w-3.5 shrink-0 opacity-80" />
                  ) : (
                    <Icon className="h-3.5 w-3.5 shrink-0" />
                  )}
                  <span>{label}</span>
                </button>
              );
            })}
          </nav>
        </header>

        {connectionMode === 'localhost' && !bridgeConnected && connectionError && (
          <div
            role="status"
            className={`flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs ${theme.textPrimary}`}
          >
            <span className="font-medium text-amber-300">
              Mode FLOOD belum terhubung. Pastikan server lokal perangkat aktif.
            </span>
            <div className="flex shrink-0 items-center gap-1.5">
              <button
                type="button"
                onClick={() => retryConnectionNow()}
                className={`h-7 rounded-lg px-2.5 text-[10px] font-extrabold uppercase tracking-wider ${theme.darkBtn}`}
              >
                COBA LAGI
              </button>
              <button
                type="button"
                onClick={() => setConnectionMode('server')}
                className={`h-7 rounded-lg px-2.5 text-[10px] font-extrabold uppercase tracking-wider ${theme.limeBtn}`}
              >
                KE DUEL
              </button>
            </div>
          </div>
        )}

        {/* Keep all tab panels mounted so switching tabs preserves all typed inputs and local drafts */}
        <main>
          <div className={activeTab === 'setting' ? '' : 'hidden'} aria-hidden={activeTab !== 'setting'}>
            <TabFreezeGate active={activeTab === 'setting'}>
              <SettingView
                theme={theme}
                themeId={themeId}
                onChangeTheme={handleChangeTheme}
                accounts={snapshot.accounts}
                bridgeConnected={bridgeConnected}
                connectionMode={connectionMode}
                onOpenModePicker={() => setShowModeModal(true)}
                slots={slots}
                onChangeSlots={handleChangeSlots}
                allowExtraSlots={allowExtraSlots}
                slotMode={slotMode}
                onChangeSlotMode={handleChangeSlotMode}
                accessUsername={accessUser.username}
                onOpenAdminPanel={
                  accessUser.username.toLowerCase() === 'gantar'
                    ? () => setShowAdminModal(true)
                    : undefined
                }
                onLogoutAccess={handleLogoutAccess}
                onNotify={notify}
              />
            </TabFreezeGate>
          </div>

          {!isLocalMode && visitedTabs.duel && (
            <div className={activeTab === 'duel' ? '' : 'hidden'} aria-hidden={activeTab !== 'duel'}>
              <TabFreezeGate active={activeTab === 'duel'}>
                <Suspense
                  fallback={
                    <div className={`rounded-xl border p-6 text-center text-xs font-bold uppercase tracking-wider ${theme.cardBg} ${theme.cardBorder} ${theme.textMuted}`}>
                      Memuat DUEL...
                    </div>
                  }
                >
                  <DuelView
                    theme={theme}
                    accounts={snapshot.accounts}
                    rooms={snapshot.rooms}
                    voteKickConfig={snapshot.voteKickConfig}
                    voteKickRun={snapshot.voteKickRun}
                    voteTimer={snapshot.voteTimer}
                    kickSync={snapshot.kickSync}
                    serverTimeMs={snapshot.serverTimeMs}
                    kickedTargets={snapshot.kickedTargets}
                    roomInput={roomInput}
                    onChangeRoomInput={setRoomInput}
                    onNotify={notify}
                  />
                </Suspense>
              </TabFreezeGate>
            </div>
          )}

          {isLocalMode && visitedTabs.flood && (
            <div className={activeTab === 'flood' ? '' : 'hidden'} aria-hidden={activeTab !== 'flood'}>
              <TabFreezeGate active={activeTab === 'flood'}>
                <Suspense
                  fallback={
                    <div className={`rounded-xl border p-6 text-center text-xs font-bold uppercase tracking-wider ${theme.cardBg} ${theme.cardBorder} ${theme.textMuted}`}>
                      Memuat FLOOD...
                    </div>
                  }
                >
                  <FloodView
                    theme={theme}
                    accounts={snapshot.accounts}
                    floodRun={snapshot.floodRun}
                    floodRoomInput={floodRoomInput}
                    onChangeFloodRoomInput={setFloodRoomInput}
                    onNotify={notify}
                  />
                </Suspense>
              </TabFreezeGate>
            </div>
          )}

          {!isLocalMode && visitedTabs.guard && (
            <div className={activeTab === 'guard' ? '' : 'hidden'} aria-hidden={activeTab !== 'guard'}>
              <TabFreezeGate active={activeTab === 'guard'}>
                {featureUnlocked ? (
                  <div className="space-y-2.5">
                    <div className="flex justify-end">
                      <button
                        type="button"
                        onClick={() => void handleLockFeatures()}
                        className={`inline-flex h-8 items-center gap-1.5 rounded-lg px-3 text-[11px] font-bold uppercase tracking-wider ${theme.darkBtn}`}
                      >
                        <Lock className="h-3 w-3" />
                        <span>KUNCI TAB</span>
                      </button>
                    </div>
                    <Suspense
                      fallback={
                        <div className={`rounded-xl border p-6 text-center text-xs font-bold uppercase tracking-wider ${theme.cardBg} ${theme.cardBorder} ${theme.textMuted}`}>
                          Memuat GUARD...
                        </div>
                      }
                    >
                      <GuardView
                        theme={theme}
                        guard={snapshot.guard}
                        onNotify={notify}
                      />
                    </Suspense>
                  </div>
                ) : (
                  <PinLockCard
                    theme={theme}
                    tabLabel="GUARD"
                    onUnlocked={handleFeaturesUnlocked}
                    onNotify={notify}
                  />
                )}
              </TabFreezeGate>
            </div>
          )}

          {!isLocalMode && visitedTabs.flat && (
            <div className={activeTab === 'flat' ? '' : 'hidden'} aria-hidden={activeTab !== 'flat'}>
              <TabFreezeGate active={activeTab === 'flat'}>
                <Suspense
                  fallback={
                    <div className={`rounded-xl border p-6 text-center text-xs font-bold uppercase tracking-wider ${theme.cardBg} ${theme.cardBorder} ${theme.textMuted}`}>
                      Memuat FLAT...
                    </div>
                  }
                >
                  <FlatView
                    theme={theme}
                    bank={snapshot.bank}
                    flatRun={snapshot.flatRun}
                    accounts={snapshot.accounts}
                    slots={slots}
                    onNotify={notify}
                  />
                </Suspense>
              </TabFreezeGate>
            </div>
          )}
        </main>
      </div>

      {showModeModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/85 p-3 sm:p-4">
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="mode-select-title"
            className={`relative w-full max-w-[380px] max-h-[calc(100dvh-2rem)] overflow-y-auto overflow-x-hidden rounded-3xl border text-center shadow-2xl ${theme.cardBg} ${theme.cardBorder} ${
              theme.isDark ? 'shadow-black/60' : 'shadow-slate-900/20'
            }`}
          >
            <div className="w-full overflow-hidden border-b border-sky-500/20 bg-[#010A1B]">
              <img
                src="/assets/migsockpy-logo.webp"
                alt="MIGSOCKPY"
                referrerPolicy="no-referrer"
                className="block aspect-square max-h-[52dvh] w-full bg-[#010A1B] object-contain"
              />
            </div>

            <div className="space-y-4 px-5 pb-5 pt-4 sm:px-6 sm:pb-6">
              <h2
                id="mode-select-title"
                className={`text-base sm:text-lg font-extrabold uppercase tracking-[0.12em] text-balance ${theme.textPrimary}`}
              >
                PILIH PENGGUNAAN
              </h2>

              <div className="grid grid-cols-2 items-stretch gap-3">
                <button
                  type="button"
                  aria-pressed={connectionMode === 'localhost'}
                  onClick={() => handleSelectMode('localhost')}
                  className={`group relative flex min-h-[138px] flex-col items-center justify-center gap-2.5 rounded-2xl border px-3 py-4 transition-[transform,border-color,background-color,box-shadow] duration-150 hover:-translate-y-0.5 active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#D6F943] focus-visible:ring-offset-2 ${
                    connectionMode === 'localhost'
                      ? theme.isDark
                        ? 'border-[#D6F943] bg-[#D6F943] text-[#090D16] shadow-lg shadow-[#D6F943]/20 focus-visible:ring-offset-[#0D1320]'
                        : 'border-[#A3CC0E] bg-[#BFE81E] text-slate-950 shadow-lg shadow-[#BFE81E]/30 focus-visible:ring-offset-white'
                      : theme.isDark
                        ? 'border-white/10 bg-white/[0.03] text-slate-100 hover:border-amber-400/60 hover:bg-amber-500/[0.07] focus-visible:ring-offset-[#0D1320]'
                        : 'border-slate-200 bg-slate-50 text-slate-900 hover:border-amber-400 hover:bg-amber-50/60 focus-visible:ring-offset-white'
                  }`}
                >
                  {connectionMode === 'localhost' && (
                    <span
                      aria-hidden="true"
                      className="absolute right-2.5 top-2.5 flex h-5 w-5 items-center justify-center rounded-full bg-black/15"
                    >
                      <Check className="h-3.5 w-3.5 stroke-[2.75]" />
                    </span>
                  )}
                  <span
                    className={`flex h-12 w-12 items-center justify-center rounded-2xl border transition-transform duration-150 group-hover:scale-105 ${
                      connectionMode === 'localhost'
                        ? 'border-black/10 bg-black/10 text-[#090D16]'
                        : theme.isDark
                          ? 'border-amber-500/25 bg-amber-500/15 text-amber-400'
                          : 'border-amber-200 bg-amber-100/80 text-amber-600'
                    }`}
                  >
                    <Flame className="h-6 w-6 stroke-[2.2]" />
                  </span>
                  <div className="space-y-0.5">
                    <span className="block text-sm font-extrabold uppercase tracking-[0.08em]">
                      FLOOD
                    </span>
                    <span
                      className={`block text-[11px] font-medium ${
                        connectionMode === 'localhost'
                          ? 'text-[#090D16]/75'
                          : localBackendReady === false
                            ? theme.isDark
                              ? 'text-rose-400'
                              : 'text-rose-600'
                            : theme.textMuted
                      }`}
                    >
                      {localBackendReady === true
                        ? 'Lokal · Siap'
                        : localBackendReady === false
                          ? 'Lokal · Belum Aktif'
                          : 'Mode Lokal'}
                    </span>
                  </div>
                </button>

                <button
                  type="button"
                  aria-pressed={connectionMode === 'server'}
                  onClick={() => handleSelectMode('server')}
                  className={`group relative flex min-h-[138px] flex-col items-center justify-center gap-2.5 rounded-2xl border px-3 py-4 transition-[transform,border-color,background-color,box-shadow] duration-150 hover:-translate-y-0.5 active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#D6F943] focus-visible:ring-offset-2 ${
                    connectionMode === 'server'
                      ? theme.isDark
                        ? 'border-[#D6F943] bg-[#D6F943] text-[#090D16] shadow-lg shadow-[#D6F943]/20 focus-visible:ring-offset-[#0D1320]'
                        : 'border-[#A3CC0E] bg-[#BFE81E] text-slate-950 shadow-lg shadow-[#BFE81E]/30 focus-visible:ring-offset-white'
                      : theme.isDark
                        ? 'border-white/10 bg-white/[0.03] text-slate-100 hover:border-sky-400/60 hover:bg-sky-500/[0.07] focus-visible:ring-offset-[#0D1320]'
                        : 'border-slate-200 bg-slate-50 text-slate-900 hover:border-sky-400 hover:bg-sky-50/60 focus-visible:ring-offset-white'
                  }`}
                >
                  {connectionMode === 'server' && (
                    <span
                      aria-hidden="true"
                      className="absolute right-2.5 top-2.5 flex h-5 w-5 items-center justify-center rounded-full bg-black/15"
                    >
                      <Check className="h-3.5 w-3.5 stroke-[2.75]" />
                    </span>
                  )}
                  <span
                    className={`flex h-12 w-12 items-center justify-center rounded-2xl border transition-transform duration-150 group-hover:scale-105 ${
                      connectionMode === 'server'
                        ? 'border-black/10 bg-black/10 text-[#090D16]'
                        : theme.isDark
                          ? 'border-sky-500/25 bg-sky-500/15 text-sky-400'
                          : 'border-sky-200 bg-sky-100/80 text-sky-600'
                    }`}
                  >
                    <Swords className="h-6 w-6 stroke-[2.2]" />
                  </span>
                  <div className="space-y-0.5">
                    <span className="block text-sm font-extrabold uppercase tracking-[0.08em]">
                      DUEL
                    </span>
                    <span
                      className={`block text-[11px] font-medium ${
                        connectionMode === 'server' ? 'text-[#090D16]/75' : theme.textMuted
                      }`}
                    >
                      Mode Server
                    </span>
                  </div>
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {showAdminModal && accessUser.username.toLowerCase() === 'gantar' && (
        <AdminPanelModal
          theme={theme}
          onClose={() => setShowAdminModal(false)}
          onNotify={notify}
        />
      )}

      <OfflineIndicator />
    </div>
  );
}
