import React, { memo, useCallback, useEffect, useRef, useState } from 'react';
import {
  Flame,
  Laptop,
  Lock,
  Server,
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
  subscribeFeatureUnlock,
  useMigPyEngine,
  type ConnectionMode,
} from './lib/api';
import { SettingView, type AccountSlotDraft } from './components/SettingView';
import { DuelView } from './components/DuelView';
import { FloodView } from './components/FloodView';
import { FlatView } from './components/FlatView';
import { GuardView } from './components/GuardView';
import { OfflineIndicator } from './components/OfflineIndicator';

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
const LOCKED_TABS: ReadonlySet<MainTab> = new Set<MainTab>(['flood', 'guard']);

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
  const {
    snapshot,
    bridgeConnected,
    connectionMode,
    connectionError,
    setConnectionMode,
    retryConnectionNow,
  } = useMigPyEngine();
  const [activeTab, setActiveTab] = useState<MainTab>('setting');
  const [themeId, setThemeId] = useState<UiThemeId>(() => {
    const saved = localStorage.getItem('migpy_ui_theme') as UiThemeId | null;
    return saved && UI_THEMES[saved] ? saved : 'midnight';
  });
  const [slots, setSlots] = useState<AccountSlotDraft[]>(createDefaultSlots);
  const [roomInput, setRoomInput] = useState<string>('');
  const [floodRoomInput, setFloodRoomInput] = useState<string>('');
  const [featureUnlocked, setFeatureUnlocked] = useState<boolean>(false);
  const [showModeModal, setShowModeModal] = useState<boolean>(() => {
    if (typeof window === 'undefined') return true;
    return !window.location.search.includes('mode_selected=1');
  });
  const [localBackendReady, setLocalBackendReady] = useState<boolean | null>(null);

  const theme = UI_THEMES[themeId];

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

  const allowExtraSlots = featureUnlocked || connectionMode === 'localhost';
  const featureUnlockedRef = useRef<boolean>(false);
  featureUnlockedRef.current = featureUnlocked;
  const allowExtraSlotsRef = useRef<boolean>(allowExtraSlots);
  allowExtraSlotsRef.current = allowExtraSlots;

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
    if (connectionMode !== 'localhost') {
      allowExtraSlotsRef.current = false;
      setSlots((prev) => {
        if (prev.length <= MAX_LOGIN_SLOTS) return prev;
        const clamped = clampSlotsToMaxTen(prev);
        persistSlotsIfEnabled(clamped);
        return clamped;
      });
    }
  }, [connectionMode, persistSlotsIfEnabled]);

  return (
    <div className={`min-h-screen flex flex-col ${theme.pageBg}`}>
      <div className="mx-auto w-full max-w-5xl flex-1 px-3 py-2 sm:px-4 sm:py-3 space-y-3">
        {/* Top 5-Tab Switcher Bar */}
        <header
          className={`sticky top-2 z-30 rounded-xl border p-1 ${theme.tabBarBg}`}
        >
          <nav
            aria-label="Navigasi utama"
            className="grid grid-cols-5 gap-1"
          >
            {NAV_ITEMS.map(({ id, label, Icon }) => {
              const active = activeTab === id;
              const isFloodUnlocked = featureUnlocked || connectionMode === 'localhost';
              const isLocked =
                LOCKED_TABS.has(id) && (id === 'flood' ? !isFloodUnlocked : !featureUnlocked);
              return (
                <button
                  key={id}
                  type="button"
                  onClick={() => setActiveTab(id)}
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
              Mode LOCALHOST belum terhubung. Pastikan server lokal perangkat aktif.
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
                KE SERVER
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
                onNotify={notify}
              />
            </TabFreezeGate>
          </div>

          <div className={activeTab === 'duel' ? '' : 'hidden'} aria-hidden={activeTab !== 'duel'}>
            <TabFreezeGate active={activeTab === 'duel'}>
              <DuelView
                theme={theme}
                accounts={snapshot.accounts}
                rooms={snapshot.rooms}
                voteKickConfig={snapshot.voteKickConfig}
                voteKickRun={snapshot.voteKickRun}
                autoLoop={snapshot.autoLoop}
                voteTimer={snapshot.voteTimer}
                kickSync={snapshot.kickSync}
                serverTimeMs={snapshot.serverTimeMs}
                kickedTargets={snapshot.kickedTargets}
                roomInput={roomInput}
                onChangeRoomInput={setRoomInput}
                onNotify={notify}
              />
            </TabFreezeGate>
          </div>

          <div className={activeTab === 'flood' ? '' : 'hidden'} aria-hidden={activeTab !== 'flood'}>
            <TabFreezeGate active={activeTab === 'flood'}>
              {featureUnlocked || connectionMode === 'localhost' ? (
                <div className="space-y-2.5">
                  {featureUnlocked && (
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
                  )}
                  <FloodView
                    theme={theme}
                    accounts={snapshot.accounts}
                    floodRun={snapshot.floodRun}
                    floodRoomInput={floodRoomInput}
                    onChangeFloodRoomInput={setFloodRoomInput}
                    onNotify={notify}
                  />
                </div>
              ) : (
                <PinLockCard
                  theme={theme}
                  tabLabel="FLOOD"
                  onUnlocked={() => setFeatureUnlocked(true)}
                  onNotify={notify}
                />
              )}
            </TabFreezeGate>
          </div>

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
                  <GuardView
                    theme={theme}
                    guard={snapshot.guard}
                    onNotify={notify}
                  />
                </div>
              ) : (
                <PinLockCard
                  theme={theme}
                  tabLabel="GUARD"
                  onUnlocked={() => setFeatureUnlocked(true)}
                  onNotify={notify}
                />
              )}
            </TabFreezeGate>
          </div>

          <div className={activeTab === 'flat' ? '' : 'hidden'} aria-hidden={activeTab !== 'flat'}>
            <TabFreezeGate active={activeTab === 'flat'}>
              <FlatView
                theme={theme}
                bank={snapshot.bank}
                flatRun={snapshot.flatRun}
                accounts={snapshot.accounts}
                slots={slots}
                onNotify={notify}
              />
            </TabFreezeGate>
          </div>
        </main>
      </div>

      {showModeModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4 backdrop-blur-xs">
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="mode-select-title"
            className={`w-full max-w-sm rounded-2xl border p-6 text-center space-y-5 ${theme.cardBg} ${theme.cardBorder}`}
          >
            <img
              src="/assets/migsockpy-logo.png"
              alt="MIGSOCKPY"
              referrerPolicy="no-referrer"
              className="mx-auto h-24 w-24 rounded-2xl border border-sky-500/35 bg-[#010A1B] object-cover shadow-lg shadow-sky-500/15"
            />
            <div className="space-y-1">
              <h2
                id="mode-select-title"
                className={`text-sm font-extrabold uppercase tracking-wider ${theme.textPrimary}`}
              >
                Pilih Mode Koneksi
              </h2>
              <p className={`text-xs ${theme.textMuted}`}>
                Tentukan koneksi yang akan digunakan
              </p>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <button
                type="button"
                aria-pressed={connectionMode === 'localhost'}
                onClick={() => handleSelectMode('localhost')}
                className={`flex flex-col items-center justify-center gap-2 rounded-xl border px-3 py-4 transition-transform active:scale-[0.98] ${
                  connectionMode === 'localhost'
                    ? `${theme.limeBtn} border-[#D6F943]`
                    : `${theme.darkBtn} ${theme.cardBorder} hover:border-[#D6F943]`
                }`}
              >
                <Laptop className="h-6 w-6" />
                <span className="text-xs font-extrabold uppercase tracking-wider">
                  LOCALHOST
                </span>
                <span
                  className={`inline-flex items-center gap-1 text-[10px] font-medium ${
                    connectionMode === 'localhost' ? 'text-slate-900/80' : theme.textMuted
                  }`}
                >
                  <span
                    className={`h-1.5 w-1.5 rounded-full ${
                      localBackendReady === true
                        ? 'bg-emerald-500'
                        : localBackendReady === false
                          ? 'bg-rose-500'
                          : 'bg-slate-400'
                    }`}
                  />
                  {localBackendReady === true
                    ? 'Lokal Siap'
                    : localBackendReady === false
                      ? 'Belum Aktif'
                      : 'Koneksi Perangkat'}
                </span>
              </button>
              <button
                type="button"
                aria-pressed={connectionMode === 'server'}
                onClick={() => handleSelectMode('server')}
                className={`flex flex-col items-center justify-center gap-2 rounded-xl border px-3 py-4 transition-transform active:scale-[0.98] ${
                  connectionMode === 'server'
                    ? `${theme.limeBtn} border-[#D6F943]`
                    : `${theme.darkBtn} ${theme.cardBorder} hover:border-[#D6F943]`
                }`}
              >
                <Server className="h-6 w-6" />
                <span className="text-xs font-extrabold uppercase tracking-wider">
                  SERVER
                </span>
                <span
                  className={`text-[10px] font-medium ${
                    connectionMode === 'server' ? 'text-slate-900/80' : theme.textMuted
                  }`}
                >
                  Koneksi VPS
                </span>
              </button>
            </div>
          </div>
        </div>
      )}

      <OfflineIndicator />
    </div>
  );
}
