import React, { useEffect, useMemo, useState } from 'react';
import { Check, Moon, Sun, X } from 'lucide-react';
import type { UiThemeId } from '../types';
import { UI_THEME_LIST, type UiThemeTokens } from '../lib/themes';

type ThemeFilter = 'all' | 'dark' | 'light';

interface ThemePickerModalProps {
  open: boolean;
  theme: UiThemeTokens;
  themeId: UiThemeId;
  onSelectTheme: (id: UiThemeId) => void;
  onClose: () => void;
}

export const ThemePickerModal: React.FC<ThemePickerModalProps> = ({
  open,
  theme,
  themeId,
  onSelectTheme,
  onClose,
}) => {
  const [filter, setFilter] = useState<ThemeFilter>('all');

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onClose]);

  const darkCount = useMemo(() => UI_THEME_LIST.filter((t) => t.isDark).length, []);
  const lightCount = UI_THEME_LIST.length - darkCount;

  const filteredThemes = useMemo(() => {
    if (filter === 'dark') return UI_THEME_LIST.filter((t) => t.isDark);
    if (filter === 'light') return UI_THEME_LIST.filter((t) => !t.isDark);
    return UI_THEME_LIST;
  }, [filter]);

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-end justify-center bg-black/60 p-0 backdrop-blur-sm sm:items-center sm:p-4"
      onClick={onClose}
      role="dialog"
      aria-modal="true"
      aria-label="Pilih tema tampilan"
    >
      <div
        className={`flex max-h-[88vh] w-full max-w-2xl flex-col overflow-hidden rounded-t-3xl border shadow-2xl sm:rounded-2xl ${theme.cardBg} ${theme.cardBorder} ${theme.textPrimary}`}
        onClick={(e) => e.stopPropagation()}
      >
        {/* Mobile grab handle */}
        <div className="flex justify-center pt-2.5 sm:hidden" aria-hidden="true">
          <div className="h-1 w-10 rounded-full bg-current opacity-20" />
        </div>

        {/* Header */}
        <div className={`flex items-center justify-between gap-3 border-b px-4 py-3.5 sm:px-5 ${theme.cardBorder}`}>
          <div className="min-w-0">
            <h2 className="font-display text-base font-bold leading-tight sm:text-lg">
              Pilih Tema
            </h2>
            <p className={`mt-0.5 truncate text-xs ${theme.textMuted}`}>
              <span>{UI_THEME_LIST.length} tema</span>
              <span className="mx-1.5" aria-hidden="true">·</span>
              <span>Aktif: {theme.shortName}</span>
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Tutup pemilih tema"
            className={`inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-xl transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-current ${theme.darkBtn}`}
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Filter segmented control */}
        <div className="px-4 pt-3.5 sm:px-5">
          <div
            className={`inline-flex w-full rounded-xl border p-1 sm:w-auto ${theme.inputBg} ${theme.cardBorder}`}
            role="tablist"
            aria-label="Filter kategori tema"
          >
            <button
              type="button"
              role="tab"
              aria-selected={filter === 'all'}
              onClick={() => setFilter('all')}
              className={`min-h-[38px] flex-1 rounded-lg px-3.5 text-xs font-semibold whitespace-nowrap transition-colors sm:flex-none ${
                filter === 'all' ? theme.limeBtn : theme.tabInactive
              }`}
            >
              Semua ({UI_THEME_LIST.length})
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={filter === 'dark'}
              onClick={() => setFilter('dark')}
              className={`inline-flex min-h-[38px] flex-1 items-center justify-center gap-1.5 rounded-lg px-3.5 text-xs font-semibold whitespace-nowrap transition-colors sm:flex-none ${
                filter === 'dark' ? theme.limeBtn : theme.tabInactive
              }`}
            >
              <Moon className="h-3.5 w-3.5 shrink-0" />
              <span>Gelap ({darkCount})</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={filter === 'light'}
              onClick={() => setFilter('light')}
              className={`inline-flex min-h-[38px] flex-1 items-center justify-center gap-1.5 rounded-lg px-3.5 text-xs font-semibold whitespace-nowrap transition-colors sm:flex-none ${
                filter === 'light' ? theme.limeBtn : theme.tabInactive
              }`}
            >
              <Sun className="h-3.5 w-3.5 shrink-0" />
              <span>Terang ({lightCount})</span>
            </button>
          </div>
        </div>

        {/* Live theme preview grid */}
        <div className="flex-1 overflow-y-auto px-4 py-3.5 sm:px-5 sm:py-4">
          <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-3 sm:gap-3">
            {filteredThemes.map((item) => {
              const active = item.id === themeId;
              const p = item.preview;
              return (
                <button
                  key={item.id}
                  type="button"
                  aria-pressed={active}
                  onClick={() => onSelectTheme(item.id)}
                  style={{
                    backgroundColor: p.card,
                    borderColor: active ? p.accent : p.border,
                    boxShadow: active ? `0 0 0 1px ${p.accent}` : undefined,
                  }}
                  className="group relative flex flex-col overflow-hidden rounded-xl border p-2 text-left transition-transform duration-150 active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:ring-offset-transparent"
                >
                  {/* Mini app canvas preview */}
                  <div
                    style={{
                      backgroundColor: p.bg,
                      borderColor: p.border,
                    }}
                    className="relative flex h-20 w-full flex-col justify-between overflow-hidden rounded-lg border p-2"
                  >
                    {/* Mini top bar */}
                    <div className="flex items-center justify-between gap-1.5">
                      <div className="flex items-center gap-1">
                        <span
                          style={{ backgroundColor: p.accent }}
                          className="h-2.5 w-2.5 rounded-[4px]"
                        />
                        <span
                          style={{ backgroundColor: p.text, opacity: 0.78 }}
                          className="h-1.5 w-10 rounded-full"
                        />
                      </div>
                      <span
                        style={{ backgroundColor: p.accent }}
                        className="h-2.5 w-6 rounded-[4px]"
                      />
                    </div>

                    {/* Mini card surface */}
                    <div
                      style={{
                        backgroundColor: p.card,
                        borderColor: p.border,
                      }}
                      className="space-y-1.5 rounded-md border p-1.5"
                    >
                      <div className="flex items-center gap-1.5">
                        <span
                          style={{ backgroundColor: p.input, borderColor: p.border }}
                          className="h-3 flex-1 rounded border"
                        />
                        <span
                          style={{ backgroundColor: p.accent }}
                          className="h-3 w-7 rounded"
                        />
                      </div>
                      <div className="flex items-center gap-1">
                        <span
                          style={{ backgroundColor: p.muted, opacity: 0.5 }}
                          className="h-1 w-8 rounded-full"
                        />
                        <span
                          style={{ backgroundColor: p.muted, opacity: 0.3 }}
                          className="h-1 w-5 rounded-full"
                        />
                      </div>
                    </div>

                    {/* Active checkmark */}
                    {active && (
                      <span
                        style={{
                          backgroundColor: p.accent,
                          color: p.accentText,
                        }}
                        className="absolute right-1.5 top-1.5 flex h-5 w-5 items-center justify-center rounded-full shadow-sm"
                        aria-hidden="true"
                      >
                        <Check className="h-3 w-3 stroke-[3]" />
                      </span>
                    )}
                  </div>

                  {/* Theme name & swatches */}
                  <div className="mt-2 flex items-center justify-between gap-2 px-0.5">
                    <div className="min-w-0">
                      <div
                        style={{ color: p.text }}
                        className="truncate text-xs font-bold leading-tight sm:text-sm"
                      >
                        {item.shortName}
                      </div>
                      <div
                        style={{ color: p.muted }}
                        className="mt-0.5 truncate text-[11px] leading-tight"
                      >
                        {item.subtitle}
                      </div>
                    </div>
                    <div className="flex shrink-0 -space-x-1" aria-hidden="true">
                      <span
                        style={{ backgroundColor: p.bg, borderColor: p.border }}
                        className="h-3.5 w-3.5 rounded-full border"
                      />
                      <span
                        style={{ backgroundColor: p.card, borderColor: p.border }}
                        className="h-3.5 w-3.5 rounded-full border"
                      />
                      <span
                        style={{ backgroundColor: p.accent, borderColor: p.card }}
                        className="h-3.5 w-3.5 rounded-full border"
                      />
                    </div>
                  </div>
                </button>
              );
            })}
          </div>
        </div>

        {/* Footer */}
        <div className={`flex items-center justify-between gap-3 border-t px-4 py-3 sm:px-5 ${theme.cardBorder}`}>
          <span className={`text-xs ${theme.textMuted}`}>
            Tersimpan otomatis di perangkat
          </span>
          <button
            type="button"
            onClick={onClose}
            className={`min-h-[40px] shrink-0 rounded-xl px-5 text-xs font-extrabold uppercase tracking-wider whitespace-nowrap transition-colors ${theme.limeBtn}`}
          >
            Selesai
          </button>
        </div>
      </div>
    </div>
  );
};
