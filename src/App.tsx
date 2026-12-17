import React, { memo, useCallback, useEffect, useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  Flame,
  Settings,
  ShieldCheck,
  Swords,
  TrendingUp,
} from 'lucide-react';
import type { UiThemeId } from './types';
import { UI_THEMES } from './lib/themes';
import { useMigPyEngine } from './lib/api';
import { SettingView, type AccountSlotDraft } from './components/SettingView';
import { DuelView } from './components/DuelView';
import { FloodView } from './components/FloodView';
import { FlatView } from './components/FlatView';
import { GuardView } from './components/GuardView';
import { AnalysModal } from './components/AnalysModal';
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

function createDefaultSlots(): AccountSlotDraft[] {
  try {
    const saved = localStorage.getItem('migpy_active_slots_v1');
    if (saved) {
      const parsed = JSON.parse(saved) as Array<Partial<AccountSlotDraft>>;
      if (Array.isArray(parsed) && parsed.length >= 10) {
        return parsed.map((item, idx) => ({
          slotIndex: idx + 1,
          username: typeof item?.username === 'string' ? item.username : '',
          password: typeof item?.password === 'string' ? item.password : '',
          invisible: Boolean(item?.invisible),
        }));
      }
    }
  } catch {
    // ignore
  }
  return Array.from({ length: 10 }, (_, idx) => ({
    slotIndex: idx + 1,
    username: '',
    password: '',
    invisible: false,
  }));
}

export default function App() {
  const { snapshot, bridgeConnected } = useMigPyEngine();
  const [activeTab, setActiveTab] = useState<MainTab>('setting');
  const [themeId, setThemeId] = useState<UiThemeId>(() => {
    const saved = localStorage.getItem('migpy_ui_theme') as UiThemeId | null;
    return saved && UI_THEMES[saved] ? saved : 'midnight';
  });
  const [slots, setSlots] = useState<AccountSlotDraft[]>(createDefaultSlots);
  const [roomInput, setRoomInput] = useState<string>('goths');
  const [analysOpen, setAnalysOpen] = useState<boolean>(false);
  const [toast, setToast] = useState<{ type: 'success' | 'error'; message: string } | null>(null);

  const theme = UI_THEMES[themeId];

  useEffect(() => {
    if (theme.isDark) {
      document.documentElement.classList.add('dark');
    } else {
      document.documentElement.classList.remove('dark');
    }
  }, [theme.isDark]);

  const handleChangeSlots = useCallback((next: AccountSlotDraft[]) => {
    setSlots(next);
    if (localStorage.getItem('migpy_device_lock') === '1') {
      try {
        localStorage.setItem('migpy_active_slots_v1', JSON.stringify(next));
      } catch {
        // ignore quota errors
      }
    }
  }, []);

  const handleChangeTheme = useCallback((next: UiThemeId) => {
    setThemeId(next);
    localStorage.setItem('migpy_ui_theme', next);
  }, []);

  const notify = useCallback((type: 'success' | 'error', message: string) => {
    setToast({ type, message });
  }, []);

  const handleOpenAnalys = useCallback(() => setAnalysOpen(true), []);
  const handleCloseAnalys = useCallback(() => setAnalysOpen(false), []);

  useEffect(() => {
    if (!toast) return;
    const timer = setTimeout(() => setToast(null), 4000);
    return () => clearTimeout(timer);
  }, [toast]);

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
              return (
                <button
                  key={id}
                  type="button"
                  onClick={() => setActiveTab(id)}
                  className={`flex h-9 items-center justify-center gap-1 sm:gap-1.5 rounded-lg px-1.5 sm:px-2.5 text-[11px] sm:text-sm font-bold uppercase tracking-wide whitespace-nowrap transition-colors ${
                    active ? theme.limeBtn : theme.tabInactive
                  }`}
                >
                  <Icon className="h-3.5 w-3.5 shrink-0" />
                  <span>{label}</span>
                </button>
              );
            })}
          </nav>
        </header>

        {/* Keep all tab panels mounted so switching tabs preserves all typed inputs and local drafts */}
        <main>
          <div className={activeTab === 'setting' ? '' : 'hidden'} aria-hidden={activeTab !== 'setting'}>
            <TabFreezeGate active={activeTab === 'setting'}>
              <SettingView
                theme={theme}
                themeId={themeId}
                onChangeTheme={handleChangeTheme}
                config={snapshot.config}
                accounts={snapshot.accounts}
                bridgeConnected={bridgeConnected}
                slots={slots}
                onChangeSlots={handleChangeSlots}
                whitelist={snapshot.voteKickConfig.whitelist}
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
                voteTimer={snapshot.voteTimer}
                serverTimeMs={snapshot.serverTimeMs}
                kickedTargets={snapshot.kickedTargets}
                roomInput={roomInput}
                onChangeRoomInput={setRoomInput}
                onOpenAnalys={handleOpenAnalys}
                onNotify={notify}
              />
            </TabFreezeGate>
          </div>

          <div className={activeTab === 'flood' ? '' : 'hidden'} aria-hidden={activeTab !== 'flood'}>
            <TabFreezeGate active={activeTab === 'flood'}>
              <FloodView
                theme={theme}
                accounts={snapshot.accounts}
                floodRun={snapshot.floodRun}
                roomInput={roomInput}
                onChangeRoomInput={setRoomInput}
                onNotify={notify}
              />
            </TabFreezeGate>
          </div>

          <div className={activeTab === 'guard' ? '' : 'hidden'} aria-hidden={activeTab !== 'guard'}>
            <TabFreezeGate active={activeTab === 'guard'}>
              <GuardView
                theme={theme}
                guard={snapshot.guard}
                onNotify={notify}
              />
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

      <AnalysModal
        open={analysOpen}
        onClose={handleCloseAnalys}
        theme={theme}
        roomId={roomInput}
        accounts={snapshot.accounts}
        roomEvents={snapshot.roomEvents}
        voteKickRun={snapshot.voteKickRun}
        kickedTargets={snapshot.kickedTargets}
        logs={snapshot.logs}
        onNotify={notify}
      />

      {toast && (
        <div
          role="status"
          className={`fixed bottom-4 right-4 z-50 flex max-w-sm items-center gap-2 rounded-xl border px-3.5 py-2.5 text-xs font-medium shadow-sm ${
            toast.type === 'success'
              ? 'border-emerald-500/40 bg-emerald-950/95 text-emerald-200'
              : 'border-rose-500/40 bg-rose-950/95 text-rose-200'
          }`}
        >
          {toast.type === 'success' ? (
            <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-400" />
          ) : (
            <AlertCircle className="h-4 w-4 shrink-0 text-rose-400" />
          )}
          <span className="break-words">{toast.message}</span>
        </div>
      )}

      <OfflineIndicator />
    </div>
  );
}
