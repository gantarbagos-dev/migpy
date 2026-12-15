import React, { memo, useCallback, useEffect, useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  Settings,
  Swords,
  TrendingUp,
} from 'lucide-react';
import type { UiThemeId } from './types';
import { UI_THEMES } from './lib/themes';
import { useMigPyEngine } from './lib/api';
import { SettingView, type AccountSlotDraft } from './components/SettingView';
import { DuelView } from './components/DuelView';
import { FlatView } from './components/FlatView';
import { AnalysModal } from './components/AnalysModal';
import { OfflineIndicator } from './components/OfflineIndicator';

type MainTab = 'setting' | 'duel' | 'flat';

const FrozenTabPanel = memo(
  ({ active, children }: { active: boolean; children: React.ReactNode }) => (
    <div className={active ? 'block' : 'hidden'}>{children}</div>
  ),
  (prev, next) => !prev.active && !next.active
);

function createDefaultSlots(): AccountSlotDraft[] {
  try {
    const saved = localStorage.getItem('migpy_active_slots_v1');
    if (saved) {
      const parsed = JSON.parse(saved) as AccountSlotDraft[];
      if (Array.isArray(parsed) && parsed.length === 10) {
        return parsed;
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
  const { snapshot } = useMigPyEngine();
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

  const handleOpenAnalys = useCallback(() => {
    setAnalysOpen(true);
  }, []);

  useEffect(() => {
    if (!toast) return;
    const timer = setTimeout(() => setToast(null), 4000);
    return () => clearTimeout(timer);
  }, [toast]);

  const navItems: Array<{
    id: MainTab;
    label: string;
    Icon: React.ComponentType<{ className?: string }>;
  }> = [
    { id: 'setting', label: 'SETTING', Icon: Settings },
    { id: 'duel', label: 'DUEL', Icon: Swords },
    { id: 'flat', label: 'FLAT', Icon: TrendingUp },
  ];

  return (
    <div className={`min-h-screen flex flex-col ${theme.pageBg}`}>
      <div className="mx-auto w-full max-w-6xl flex-1 px-3 py-3 sm:px-5 sm:py-5 space-y-4">
        {/* Top 3-Tab Switcher Bar matching screenshots */}
        <header
          className={`sticky top-2 z-30 rounded-2xl border p-1.5 shadow-sm ${theme.tabBarBg}`}
        >
          <nav
            aria-label="Navigasi utama"
            className="grid grid-cols-3 gap-1.5"
          >
            {navItems.map(({ id, label, Icon }) => {
              const active = activeTab === id;
              return (
                <button
                  key={id}
                  type="button"
                  onClick={() => setActiveTab(id)}
                  className={`flex min-h-[46px] items-center justify-center gap-2 rounded-xl px-3 text-xs sm:text-sm font-extrabold uppercase tracking-wider whitespace-nowrap ${
                    active ? theme.limeBtn : theme.tabInactive
                  }`}
                >
                  <Icon className="h-4 w-4 shrink-0" />
                  <span>{label}</span>
                </button>
              );
            })}
          </nav>
        </header>

        {/* Active Views kept mounted so textbox values persist across tab switches, frozen when hidden */}
        <main>
          <FrozenTabPanel active={activeTab === 'setting'}>
            <SettingView
              theme={theme}
              themeId={themeId}
              onChangeTheme={handleChangeTheme}
              config={snapshot.config}
              accounts={snapshot.accounts}
              slots={slots}
              onChangeSlots={handleChangeSlots}
              whitelist={snapshot.voteKickConfig.whitelist}
              activeRoomId={roomInput}
              onNotify={notify}
            />
          </FrozenTabPanel>

          <FrozenTabPanel active={activeTab === 'duel'}>
            <DuelView
              theme={theme}
              accounts={snapshot.accounts}
              rooms={snapshot.rooms}
              voteKickConfig={snapshot.voteKickConfig}
              voteKickRun={snapshot.voteKickRun}
              kickedTargets={snapshot.kickedTargets}
              roomInput={roomInput}
              onChangeRoomInput={setRoomInput}
              onOpenAnalys={handleOpenAnalys}
              onNotify={notify}
            />
          </FrozenTabPanel>

          <FrozenTabPanel active={activeTab === 'flat'}>
            <FlatView
              theme={theme}
              bank={snapshot.bank}
              flatRun={snapshot.flatRun}
              accounts={snapshot.accounts}
              slots={slots}
              onNotify={notify}
            />
          </FrozenTabPanel>
        </main>
      </div>

      {analysOpen && (
        <AnalysModal
          open={analysOpen}
          onClose={() => setAnalysOpen(false)}
          theme={theme}
          roomId={roomInput}
          accounts={snapshot.accounts}
          roomEvents={snapshot.roomEvents}
          voteKickRun={snapshot.voteKickRun}
          kickedTargets={snapshot.kickedTargets}
          logs={snapshot.logs}
          onNotify={notify}
        />
      )}

      {toast && (
        <div
          role="status"
          className={`fixed bottom-5 right-5 z-50 flex max-w-sm items-center gap-2.5 rounded-xl border px-4 py-3 text-xs font-semibold shadow-lg ${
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
