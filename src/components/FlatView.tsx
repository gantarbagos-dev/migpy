import React, { memo, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowLeftRight,
  Landmark,
  LogOut,
  TrendingUp,
} from 'lucide-react';
import type {
  BankAccountState,
  FlatRunState,
  MigPyAccountState,
} from '../types';
import type { UiThemeTokens } from '../lib/themes';
import { apiRequest } from '../lib/api';
import type { AccountSlotDraft } from './SettingView';

interface FlatViewProps {
  theme: UiThemeTokens;
  bank: BankAccountState;
  flatRun: FlatRunState;
  accounts: MigPyAccountState[];
  slots: AccountSlotDraft[];
  onNotify: (type: 'success' | 'error', message: string) => void;
}

export const FlatView: React.FC<FlatViewProps> = memo(({
  theme,
  bank,
  flatRun,
  accounts,
  slots,
  onNotify,
}) => {
  const [bankUsername, setBankUsername] = useState(bank.username || '');
  const [bankPassword, setBankPassword] = useState('');
  const [bankPin, setBankPin] = useState('');
  const [jumlahFlat, setJumlahFlat] = useState('3');
  const [troopPin, setTroopPin] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [clearedOnLogout, setClearedOnLogout] = useState(false);
  const bankUserFocusedRef = useRef(false);
  const lastSyncedBankUserRef = useRef(bank.username || '');

  useEffect(() => {
    if (
      bank.loggedIn &&
      bank.username &&
      !bankUserFocusedRef.current &&
      bank.username !== lastSyncedBankUserRef.current
    ) {
      lastSyncedBankUserRef.current = bank.username;
      setBankUsername(bank.username);
    }
  }, [bank.loggedIn, bank.username]);

  useEffect(() => {
    if (bank.loggedIn || flatRun.rows.length > 0) {
      setClearedOnLogout(false);
    }
  }, [bank.loggedIn, flatRun.rows.length]);

  const parsedTargetAmount = Math.max(1, Number.parseInt(jumlahFlat, 10) || 3);

  const { accountByUsername, accountBySlot } = useMemo(() => {
    const byName = new Map<string, MigPyAccountState>();
    const bySlot = new Map<number, MigPyAccountState>();
    for (const acc of accounts) {
      byName.set(acc.username.toLowerCase(), acc);
      if (acc.slotIndex !== null && !bySlot.has(acc.slotIndex)) {
        bySlot.set(acc.slotIndex, acc);
      }
    }
    return { accountByUsername: byName, accountBySlot: bySlot };
  }, [accounts]);

  const displayRows = useMemo(() => {
    if (flatRun.rows.length > 0) {
      return flatRun.rows.map((r) => {
        const acc = accountByUsername.get(r.username.toLowerCase());
        return {
          slotIndex: r.slotIndex,
          username: r.username,
          startBalance: r.startBalance,
          targetBalance: r.targetBalance,
          phase: acc?.phase ?? 'disconnected',
          status: r.status,
          message: r.message,
        };
      });
    }

    if (clearedOnLogout) {
      return [];
    }

    const activeSlots = slots.filter((s) => s.username.trim().length > 0);
    const source = activeSlots.length > 0 ? activeSlots : slots;
    return source.map((slot) => {
      const cleanName = slot.username.trim();
      const acc = cleanName
        ? accountByUsername.get(cleanName.toLowerCase())
        : accountBySlot.get(slot.slotIndex);
      return {
        slotIndex: slot.slotIndex,
        username: cleanName || acc?.username || `migsock${slot.slotIndex}`,
        startBalance: acc?.balance ?? 0,
        targetBalance: parsedTargetAmount,
        phase: acc?.phase ?? 'disconnected',
        status: 'idle' as const,
        message: undefined,
      };
    });
  }, [flatRun.rows, clearedOnLogout, slots, accountByUsername, accountBySlot, parsedTargetAmount]);

  const progressPct =
    flatRun.totalCount > 0
      ? Math.min(100, Math.round((flatRun.processedCount / flatRun.totalCount) * 100))
      : 0;

  const handleLoginBank = async () => {
    if (!bankUsername.trim() || !bankPassword) {
      onNotify('error', 'Isi USERNAMEBANK dan PASSWORDBANK.');
      return;
    }
    setBusy('login_bank');
    try {
      const res = await apiRequest<{ bank: BankAccountState }>('/api/bank/login', 'POST', {
        username: bankUsername.trim(),
        password: bankPassword,
      });
      setClearedOnLogout(false);
      onNotify(
        'success',
        `Bank "${res.bank.username}" berhasil login (Saldo: ${res.bank.balance}).`
      );
    } catch (err) {
      onNotify('error', (err as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const handleLogoutBank = async () => {
    setBusy('logout_bank');
    try {
      await apiRequest('/api/bank/logout', 'POST');
      setClearedOnLogout(true);
      onNotify('success', 'Bank logout: daftar username dan progres flat dihapus.');
    } catch (err) {
      onNotify('error', (err as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const handleFlat = async () => {
    const filledSlots = slots
      .filter((s) => s.username.trim().length > 0)
      .map((s) => ({ slotIndex: s.slotIndex, username: s.username.trim() }));
    const fallbackAccounts =
      filledSlots.length > 0
        ? filledSlots
        : accounts.map((a, idx) => ({
            slotIndex: a.slotIndex ?? idx + 1,
            username: a.username,
          }));

    if (fallbackAccounts.length === 0) {
      onNotify('error', 'Belum ada username troop di tab SETTING.');
      return;
    }

    setClearedOnLogout(false);
    setBusy('flat');
    try {
      const res = await apiRequest<{ flatRun: FlatRunState }>('/api/bank/flat', 'POST', {
        pin: bankPin,
        targetAmount: parsedTargetAmount,
        slotUsernames: fallbackAccounts,
        bankUsername: bankUsername.trim() || undefined,
        bankPassword: bankPassword || undefined,
      });
      if (res.flatRun.failCount > 0 && res.flatRun.successCount === 0) {
        onNotify('error', res.flatRun.statusText);
      } else {
        onNotify('success', res.flatRun.statusText);
      }
    } catch (err) {
      onNotify('error', (err as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const handleEvenOut = async () => {
    setClearedOnLogout(false);
    setBusy('even_out');
    try {
      const res = await apiRequest<{ flatRun: FlatRunState }>('/api/bank/even-out', 'POST', {
        pin: troopPin,
      });
      if (res.flatRun.failCount > 0 && res.flatRun.successCount === 0) {
        onNotify('error', res.flatRun.statusText);
      } else {
        onNotify('success', res.flatRun.statusText);
      }
    } catch (err) {
      onNotify('error', (err as Error).message);
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="grid grid-cols-1 gap-4 lg:grid-cols-12 lg:items-start">
      {/* Left Column: Bank Credentials & Transfer Actions */}
      <div className="lg:col-span-5">
        <section className={`rounded-2xl border p-4 sm:p-5 space-y-4 ${theme.cardBg} ${theme.cardBorder}`}>
          <div className="grid grid-cols-2 gap-3">
            <label className="block space-y-1.5">
              <span className={`block text-[11px] font-bold uppercase tracking-wider ${theme.textMuted}`}>
                USERNAMEBANK
              </span>
              <input
                type="text"
                value={bankUsername}
                onFocus={() => {
                  bankUserFocusedRef.current = true;
                }}
                onBlur={() => {
                  bankUserFocusedRef.current = false;
                }}
                onChange={(e) => setBankUsername(e.target.value)}
                placeholder="Username bank"
                className={`min-h-[46px] w-full rounded-xl border px-3.5 text-sm font-mono outline-none focus:border-[#D6F943] ${theme.inputBg} ${theme.inputBorder}`}
              />
            </label>
            <label className="block space-y-1.5">
              <span className={`block text-[11px] font-bold uppercase tracking-wider ${theme.textMuted}`}>
                PASSWORDBANK
              </span>
              <input
                type="password"
                value={bankPassword}
                onChange={(e) => setBankPassword(e.target.value)}
                placeholder="Password bank"
                className={`min-h-[46px] w-full rounded-xl border px-3.5 text-sm font-mono outline-none focus:border-[#D6F943] ${theme.inputBg} ${theme.inputBorder}`}
              />
            </label>
          </div>

          <div className="grid grid-cols-2 gap-3">
            <label className="block space-y-1.5">
              <span className={`block text-[11px] font-bold uppercase tracking-wider ${theme.textMuted}`}>
                PIN
              </span>
              <input
                type="password"
                value={bankPin}
                onChange={(e) => setBankPin(e.target.value)}
                placeholder="PIN transfer"
                className={`min-h-[46px] w-full rounded-xl border px-3.5 text-sm font-mono outline-none focus:border-[#D6F943] ${theme.inputBg} ${theme.inputBorder}`}
              />
            </label>
            <label className="block space-y-1.5">
              <span className={`block text-[11px] font-bold uppercase tracking-wider ${theme.textMuted}`}>
                JUMLAH FLAT
              </span>
              <input
                type="number"
                min={1}
                value={jumlahFlat}
                onChange={(e) => setJumlahFlat(e.target.value)}
                className={`min-h-[46px] w-full rounded-xl border px-3.5 text-sm font-mono tabular-nums outline-none focus:border-[#D6F943] ${theme.inputBg} ${theme.inputBorder}`}
              />
            </label>
          </div>

          {/* Bank Balance & Login/Logout Row */}
          <div className="space-y-1.5">
            <span className={`block text-[11px] font-bold uppercase tracking-wider ${theme.textMuted}`}>
              SALDO BANK
            </span>
            <div className="flex flex-wrap items-center gap-2.5">
              <div className="min-w-[44px] font-mono text-lg font-extrabold tabular-nums text-emerald-400">
                {bank.balance}
              </div>
              <button
                type="button"
                disabled={busy === 'login_bank'}
                onClick={() => void handleLoginBank()}
                className={`inline-flex min-h-[46px] flex-1 items-center justify-center gap-2 rounded-xl px-3.5 text-xs font-extrabold uppercase tracking-wider whitespace-nowrap disabled:opacity-50 ${theme.limeBtn}`}
              >
                <Landmark className="h-4 w-4" />
                <span>{busy === 'login_bank' ? 'PROSES...' : 'LOGIN BANK'}</span>
              </button>
              <button
                type="button"
                disabled={!bank.loggedIn || busy === 'logout_bank'}
                onClick={() => void handleLogoutBank()}
                className={`inline-flex min-h-[46px] flex-1 items-center justify-center gap-2 rounded-xl px-3.5 text-xs font-extrabold uppercase tracking-wider whitespace-nowrap disabled:opacity-45 ${theme.coralBtn}`}
              >
                <LogOut className="h-4 w-4" />
                <span>LOGOUT BANK</span>
              </button>
            </div>
          </div>

          {/* FLAT Action */}
          <button
            type="button"
            disabled={busy === 'flat' || flatRun.running}
            onClick={() => void handleFlat()}
            className={`flex min-h-[48px] w-full items-center justify-center gap-2 rounded-xl text-xs font-extrabold uppercase tracking-wider transition-colors disabled:opacity-50 ${
              bank.loggedIn
                ? theme.limeBtn
                : 'bg-[#7F9334] text-[#0B1018] hover:bg-[#8fa63c]'
            }`}
          >
            <TrendingUp className="h-4 w-4" />
            <span>{busy === 'flat' ? 'MEMPROSES FLAT...' : 'FLAT'}</span>
          </button>

          {/* PIN TROOP + EVEN OUT BALANCE TROOP */}
          <div className="space-y-2.5 pt-1">
            <label className="block space-y-1.5">
              <span className={`block text-[11px] font-bold uppercase tracking-wider ${theme.textMuted}`}>
                PIN TROOP
              </span>
              <input
                type="password"
                value={troopPin}
                onChange={(e) => setTroopPin(e.target.value)}
                placeholder="PIN transfer akun troop"
                className={`min-h-[46px] w-full rounded-xl border px-3.5 text-sm font-mono outline-none focus:border-[#D6F943] ${theme.inputBg} ${theme.inputBorder}`}
              />
            </label>
            <button
              type="button"
              disabled={busy === 'even_out' || flatRun.running}
              onClick={() => void handleEvenOut()}
              className={`flex min-h-[48px] w-full items-center justify-center gap-2 rounded-xl text-xs font-extrabold uppercase tracking-wider transition-transform active:scale-[0.99] disabled:opacity-50 ${theme.emeraldBtn}`}
            >
              <ArrowLeftRight className="h-4 w-4" />
              <span>
                {busy === 'even_out' ? 'MERATAKAN SALDO...' : 'EVEN OUT BALANCE TROOP'}
              </span>
            </button>
          </div>
        </section>
      </div>

      {/* Right Column: Progress & Transfer Table */}
      <div className="lg:col-span-7">
        <section className={`rounded-2xl border p-4 sm:p-5 space-y-4 ${theme.cardBg} ${theme.cardBorder}`}>
          <p className="text-xs sm:text-sm font-medium text-slate-300">
            {bank.loggedIn && flatRun.statusText === 'Bank belum login.'
              ? `Bank "${bank.username}" siap (Saldo: ${bank.balance}).`
              : flatRun.statusText}
          </p>

          {/* Emerald Progress Bar */}
          <div className="h-2.5 w-full overflow-hidden rounded-full bg-slate-800/80">
            <div
              className="h-full rounded-full bg-emerald-400 transition-all duration-300"
              style={{ width: `${progressPct}%` }}
            />
          </div>

          {/* Summary Stat Boxes */}
          <div className="flex flex-wrap items-center gap-2.5 font-mono text-xs tabular-nums">
            <div className={`rounded-xl border px-3.5 py-2 ${theme.inputBg} ${theme.cardBorder}`}>
              Progress{' '}
              <span className="font-bold">
                {flatRun.processedCount}/{flatRun.totalCount || displayRows.length}
              </span>
            </div>
            <div className={`rounded-xl border px-3.5 py-2 ${theme.inputBg} ${theme.cardBorder}`}>
              Total kirim <span className="font-bold">{flatRun.sentCount}</span>
            </div>
            <div className={`rounded-xl border px-3.5 py-2 ${theme.inputBg} ${theme.cardBorder}`}>
              Berhasil <span className="font-bold text-emerald-400">{flatRun.successCount}</span>
            </div>
            <div className={`rounded-xl border px-3.5 py-2 ${theme.inputBg} ${theme.cardBorder}`}>
              Gagal <span className="font-bold text-rose-400">{flatRun.failCount}</span>
            </div>
          </div>

          {/* 10-Row Troop Transfer Table */}
          <div className={`overflow-x-auto rounded-xl border ${theme.inputBg} ${theme.cardBorder}`}>
            <table className="w-full text-left text-xs sm:text-sm">
              <thead className={`border-b border-white/10 text-[11px] font-bold uppercase tracking-wider ${theme.textMuted}`}>
                <tr>
                  <th className="px-3.5 py-3">WS</th>
                  <th className="px-3.5 py-3">USERNAME</th>
                  <th className="px-3.5 py-3 text-right">SALDO AWAL</th>
                  <th className="px-3.5 py-3 text-right">TARGET</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-white/5 font-mono tabular-nums">
                {displayRows.length === 0 ? (
                  <tr>
                    <td colSpan={4} className="px-3.5 py-6 text-center font-sans text-xs text-slate-500">
                      Daftar username kosong. Login bank atau jalankan FLAT.
                    </td>
                  </tr>
                ) : (
                  displayRows.map((row) => {
                      const dotCls =
                      row.status === 'success'
                        ? 'bg-emerald-400'
                        : row.status === 'error'
                          ? 'bg-rose-500'
                          : row.status === 'pending'
                            ? 'bg-amber-400'
                            : row.phase === 'ready'
                              ? 'bg-emerald-400'
                              : row.phase === 'error'
                                ? 'bg-rose-500'
                                : 'bg-slate-600';
                    return (
                      <tr key={`${row.slotIndex}-${row.username}`} className="hover:bg-white/[0.02]">
                        <td className="px-3.5 py-3">
                          <div className="flex items-center gap-2">
                            <span className={`h-2.5 w-2.5 shrink-0 rounded-full ${dotCls}`} />
                            <span>{row.slotIndex}</span>
                          </div>
                        </td>
                        <td className="px-3.5 py-3 text-slate-200">
                          <div>{row.username}</div>
                          {row.message && (
                            <div
                              className={`text-[10px] font-sans ${
                                row.status === 'error'
                                  ? 'text-rose-400'
                                  : row.status === 'success'
                                    ? 'text-emerald-400'
                                    : 'text-slate-400'
                              }`}
                            >
                              {row.message}
                            </div>
                          )}
                        </td>
                        <td className="px-3.5 py-3 text-right font-semibold text-slate-200">
                          {row.startBalance}
                        </td>
                        <td className="px-3.5 py-3 text-right font-bold text-emerald-400">
                          {row.targetBalance}
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
        </section>
      </div>
    </div>
  );
});

