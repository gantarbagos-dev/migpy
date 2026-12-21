import React, { memo, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowLeftRight,
  KeyRound,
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
  const [pinPassword, setPinPassword] = useState('');
  const [newPin, setNewPin] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [actionFeedback, setActionFeedback] = useState<{ type: 'success' | 'error'; text: string } | null>(null);
  const [pinFeedback, setPinFeedback] = useState<{ type: 'success' | 'error'; text: string } | null>(null);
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

  const parsedTargetAmount = Math.max(1, Number.parseInt(jumlahFlat, 10) || 3);

  const { accountByUsername, tokenAccounts } = useMemo(() => {
    const byName = new Map<string, MigPyAccountState>();
    const withToken: MigPyAccountState[] = [];
    for (const acc of accounts) {
      byName.set(acc.username.toLowerCase(), acc);
      if (acc.hasToken) {
        withToken.push(acc);
      }
    }
    return { accountByUsername: byName, tokenAccounts: withToken };
  }, [accounts]);

  const displayRows = useMemo(() => {
    if (flatRun.rows.length === 0) {
      return [];
    }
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
  }, [flatRun.rows, accountByUsername]);

  const progressPct =
    flatRun.totalCount > 0
      ? Math.min(100, Math.round((flatRun.processedCount / flatRun.totalCount) * 100))
      : 0;

  const handleLoginBank = async () => {
    if (!bankUsername.trim() || !bankPassword) {
      const msg = 'Isi USERNAMEBANK dan PASSWORDBANK.';
      setActionFeedback({ type: 'error', text: msg });
      onNotify('error', msg);
      return;
    }
    setBusy('login_bank');
    setActionFeedback(null);
    try {
      const res = await apiRequest<{ bank: BankAccountState }>('/api/bank/login', 'POST', {
        username: bankUsername.trim(),
        password: bankPassword,
      });
      const msg = `Bank "${res.bank.username}" berhasil login (Saldo: ${res.bank.balance}).`;
      setActionFeedback({ type: 'success', text: msg });
      onNotify('success', msg);
    } catch (err) {
      const msg = (err as Error).message;
      setActionFeedback({ type: 'error', text: msg });
      onNotify('error', msg);
    } finally {
      setBusy(null);
    }
  };

  const handleLogoutBank = async () => {
    setBusy('logout_bank');
    setActionFeedback(null);
    try {
      await apiRequest('/api/bank/logout', 'POST');
      const msg = 'Bank logout: daftar username dan progres flat dihapus.';
      setActionFeedback({ type: 'success', text: msg });
      onNotify('success', msg);
    } catch (err) {
      const msg = (err as Error).message;
      setActionFeedback({ type: 'error', text: msg });
      onNotify('error', msg);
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
      const msg = 'Belum ada username troop di tab SETTING.';
      setActionFeedback({ type: 'error', text: msg });
      onNotify('error', msg);
      return;
    }

    setBusy('flat');
    setActionFeedback(null);
    try {
      const res = await apiRequest<{ flatRun: FlatRunState }>('/api/bank/flat', 'POST', {
        pin: bankPin,
        targetAmount: parsedTargetAmount,
        slotUsernames: fallbackAccounts,
        bankUsername: bankUsername.trim() || undefined,
        bankPassword: bankPassword || undefined,
      });
      if (res.flatRun.failCount > 0) {
        setActionFeedback({ type: 'error', text: res.flatRun.statusText });
        onNotify('error', res.flatRun.statusText);
      } else {
        setActionFeedback({ type: 'success', text: res.flatRun.statusText });
        onNotify('success', res.flatRun.statusText);
      }
    } catch (err) {
      const msg = (err as Error).message;
      setActionFeedback({ type: 'error', text: msg });
      onNotify('error', msg);
    } finally {
      setBusy(null);
    }
  };

  const handleEvenOut = async () => {
    setBusy('even_out');
    setActionFeedback(null);
    try {
      const res = await apiRequest<{ flatRun: FlatRunState }>('/api/bank/even-out', 'POST', {
        pin: troopPin,
      });
      if (res.flatRun.failCount > 0) {
        setActionFeedback({ type: 'error', text: res.flatRun.statusText });
        onNotify('error', res.flatRun.statusText);
      } else {
        setActionFeedback({ type: 'success', text: res.flatRun.statusText });
        onNotify('success', res.flatRun.statusText);
      }
    } catch (err) {
      const msg = (err as Error).message;
      setActionFeedback({ type: 'error', text: msg });
      onNotify('error', msg);
    } finally {
      setBusy(null);
    }
  };

  const handleSetPin = async () => {
    if (tokenAccounts.length === 0) {
      const msg = 'Belum ada akun multi yang login.';
      setPinFeedback({ type: 'error', text: msg });
      onNotify('error', msg);
      return;
    }
    if (!newPin.trim()) {
      const msg = 'Masukkan PIN baru.';
      setPinFeedback({ type: 'error', text: msg });
      onNotify('error', msg);
      return;
    }
    setBusy('set_pin');
    setPinFeedback(null);
    try {
      const res = await apiRequest<{
        result?: {
          total: number;
          succeeded: number;
          failed: Array<{ username: string; error: string }>;
        };
      }>('/api/bank/pin', 'POST', {
        target: 'all_multi',
        password: pinPassword,
        newPin: newPin.trim(),
      });
      const result = res.result;
      if (result) {
        if (result.succeeded === 0) {
          const firstErr = result.failed[0];
          const msg = firstErr
            ? `Gagal update PIN (${result.failed.length}/${result.total}): ${firstErr.username} - ${firstErr.error}`
            : 'Gagal memperbarui PIN transfer.';
          setPinFeedback({ type: 'error', text: msg });
          onNotify('error', msg);
          return;
        }
        if (result.failed.length > 0) {
          const failedNames = result.failed.map((f) => f.username).join(', ');
          const msg = `PIN diperbarui ${result.succeeded}/${result.total} akun. Gagal: ${failedNames}.`;
          setPinFeedback({ type: 'error', text: msg });
          onNotify('error', msg);
          return;
        }
        setPinPassword('');
        setNewPin('');
        const msg = `PIN transfer berhasil diperbarui untuk semua ${result.succeeded} akun multi.`;
        setPinFeedback({ type: 'success', text: msg });
        onNotify('success', msg);
        return;
      }
      setPinPassword('');
      setNewPin('');
      const msg = 'PIN transfer berhasil diperbarui.';
      setPinFeedback({ type: 'success', text: msg });
      onNotify('success', msg);
    } catch (err) {
      const msg = (err as Error).message;
      setPinFeedback({ type: 'error', text: msg });
      onNotify('error', msg);
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="grid grid-cols-1 gap-3 lg:grid-cols-12 lg:items-start">
      {/* Left Column: Bank Flat, Even Out & Atur PIN Transfer */}
      <div className="space-y-3 lg:col-span-5">
        <section className={`rounded-xl border p-3.5 sm:p-4 space-y-3 ${theme.cardBg} ${theme.cardBorder}`}>
          <div className="grid grid-cols-2 gap-2.5">
            <label className="block space-y-1">
              <span className={`block text-[10px] font-bold uppercase tracking-wider ${theme.textMuted}`}>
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
                className={`h-9 sm:h-10 w-full rounded-lg border px-3 text-xs sm:text-sm font-mono outline-none focus:border-[#D6F943] ${theme.inputBg} ${theme.inputBorder}`}
              />
            </label>
            <label className="block space-y-1">
              <span className={`block text-[10px] font-bold uppercase tracking-wider ${theme.textMuted}`}>
                PASSWORDBANK
              </span>
              <input
                type="password"
                value={bankPassword}
                onChange={(e) => setBankPassword(e.target.value)}
                className={`h-9 sm:h-10 w-full rounded-lg border px-3 text-xs sm:text-sm font-mono outline-none focus:border-[#D6F943] ${theme.inputBg} ${theme.inputBorder}`}
              />
            </label>
          </div>

          <div className="grid grid-cols-2 gap-2.5">
            <label className="block space-y-1">
              <span className={`block text-[10px] font-bold uppercase tracking-wider ${theme.textMuted}`}>
                PIN
              </span>
              <input
                type="password"
                value={bankPin}
                onChange={(e) => setBankPin(e.target.value)}
                className={`h-9 sm:h-10 w-full rounded-lg border px-3 text-xs sm:text-sm font-mono outline-none focus:border-[#D6F943] ${theme.inputBg} ${theme.inputBorder}`}
              />
            </label>
            <label className="block space-y-1">
              <span className={`block text-[10px] font-bold uppercase tracking-wider ${theme.textMuted}`}>
                JUMLAH FLAT
              </span>
              <input
                type="number"
                min={1}
                value={jumlahFlat}
                onChange={(e) => setJumlahFlat(e.target.value)}
                className={`h-9 sm:h-10 w-full rounded-lg border px-3 text-xs sm:text-sm font-mono tabular-nums outline-none focus:border-[#D6F943] ${theme.inputBg} ${theme.inputBorder}`}
              />
            </label>
          </div>

          {/* Bank Balance & Login/Logout Row */}
          <div className="space-y-2">
            <div className={`flex items-center justify-between gap-2 rounded-lg border px-3 py-2 ${theme.inputBg} ${theme.cardBorder}`}>
              <span className={`text-[10px] font-bold uppercase tracking-wider ${theme.textMuted}`}>
                SALDO BANK
              </span>
              <span className="font-mono text-base font-extrabold tabular-nums text-emerald-400">
                {bank.balance}
              </span>
            </div>
            <div className="grid grid-cols-2 gap-2.5">
              <button
                type="button"
                disabled={busy === 'login_bank'}
                onClick={() => void handleLoginBank()}
                className={`inline-flex h-10 items-center justify-center gap-1.5 rounded-lg px-3 text-xs font-extrabold uppercase tracking-wider whitespace-nowrap disabled:opacity-50 ${theme.limeBtn}`}
              >
                <Landmark className="h-3.5 w-3.5 shrink-0" />
                <span>{busy === 'login_bank' ? 'PROSES...' : 'LOGIN BANK'}</span>
              </button>
              <button
                type="button"
                disabled={!bank.loggedIn || busy === 'logout_bank'}
                onClick={() => void handleLogoutBank()}
                className={`inline-flex h-10 items-center justify-center gap-1.5 rounded-lg px-3 text-xs font-extrabold uppercase tracking-wider whitespace-nowrap disabled:opacity-45 ${theme.coralBtn}`}
              >
                <LogOut className="h-3.5 w-3.5 shrink-0" />
                <span>LOGOUT BANK</span>
              </button>
            </div>
          </div>

          {/* FLAT Action */}
          <button
            type="button"
            disabled={busy === 'flat' || flatRun.running}
            onClick={() => void handleFlat()}
            className={`flex h-10 sm:h-11 w-full items-center justify-center gap-2 rounded-lg text-xs font-extrabold uppercase tracking-wider transition-colors disabled:opacity-50 ${
              bank.loggedIn
                ? theme.limeBtn
                : 'bg-[#7F9334] text-[#0B1018] hover:bg-[#8fa63c]'
            }`}
          >
            <TrendingUp className="h-4 w-4" />
            <span>{busy === 'flat' ? 'MEMPROSES FLAT...' : 'FLAT'}</span>
          </button>

          {/* PIN TROOP + EVEN OUT BALANCE TROOP */}
          <div className={`space-y-2.5 border-t pt-3 ${theme.cardBorder}`}>
            <label className="block space-y-1">
              <span className={`block text-[10px] font-bold uppercase tracking-wider ${theme.textMuted}`}>
                PIN TROOP
              </span>
              <input
                type="password"
                value={troopPin}
                onChange={(e) => setTroopPin(e.target.value)}
                className={`h-9 sm:h-10 w-full rounded-lg border px-3 text-xs sm:text-sm font-mono outline-none focus:border-[#D6F943] ${theme.inputBg} ${theme.inputBorder}`}
              />
            </label>
            <button
              type="button"
              disabled={busy === 'even_out' || flatRun.running}
              onClick={() => void handleEvenOut()}
              className={`flex h-10 sm:h-11 w-full items-center justify-center gap-2 rounded-lg text-xs font-extrabold uppercase tracking-wider transition-colors disabled:opacity-50 ${theme.emeraldBtn}`}
            >
              <ArrowLeftRight className="h-4 w-4" />
              <span>
                {busy === 'even_out' ? 'MERATAKAN SALDO...' : 'EVEN OUT BALANCE TROOP'}
              </span>
            </button>
          </div>

          {actionFeedback && (
            <p
              className={`rounded-lg border px-2.5 py-2 text-xs font-medium ${
                actionFeedback.type === 'error'
                  ? 'border-rose-500/30 bg-rose-500/10 text-rose-400'
                  : 'border-emerald-500/30 bg-emerald-500/10 text-emerald-400'
              }`}
            >
              {actionFeedback.text}
            </p>
          )}
        </section>

        {/* Card 2: Atur PIN Transfer */}
        <section className={`rounded-xl border p-3.5 sm:p-4 space-y-2.5 ${theme.cardBg} ${theme.cardBorder}`}>
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <KeyRound className="h-3.5 w-3.5 shrink-0 text-emerald-400" />
              <span className={`text-[11px] font-bold uppercase tracking-wider ${theme.textPrimary}`}>
                ATUR PIN TRANSFER
              </span>
            </div>
            <span className={`font-mono text-[10px] ${tokenAccounts.length > 0 ? 'text-emerald-400' : theme.textMuted}`}>
              {tokenAccounts.length} akun login
            </span>
          </div>

          <p className={`text-[11px] ${theme.textMuted}`}>
            {tokenAccounts.length > 0
              ? `Memperbarui PIN untuk semua ${tokenAccounts.length} akun multi yang login sekaligus.`
              : 'Belum ada akun multi yang login.'}
          </p>

          <div className="grid grid-cols-2 gap-2.5">
            <label className="block space-y-1">
              <span className={`block text-[10px] font-bold uppercase tracking-wider ${theme.textMuted}`}>
                PASSWORD AKUN
              </span>
              <input
                type="password"
                placeholder="Opsional"
                value={pinPassword}
                onChange={(e) => setPinPassword(e.target.value)}
                className={`h-9 sm:h-10 w-full rounded-lg border px-3 text-xs font-mono outline-none focus:border-[#D6F943] ${theme.inputBg} ${theme.inputBorder}`}
              />
            </label>
            <label className="block space-y-1">
              <span className={`block text-[10px] font-bold uppercase tracking-wider ${theme.textMuted}`}>
                PIN BARU
              </span>
              <input
                type="password"
                value={newPin}
                onChange={(e) => setNewPin(e.target.value)}
                className={`h-9 sm:h-10 w-full rounded-lg border px-3 text-xs font-mono outline-none focus:border-[#D6F943] ${theme.inputBg} ${theme.inputBorder}`}
              />
            </label>
          </div>

          <button
            type="button"
            disabled={busy === 'set_pin' || flatRun.running || tokenAccounts.length === 0}
            onClick={() => void handleSetPin()}
            className={`flex h-10 w-full items-center justify-center gap-2 rounded-lg text-xs font-extrabold uppercase tracking-wider transition-colors disabled:opacity-50 ${theme.darkBtn}`}
          >
            <KeyRound className="h-3.5 w-3.5" />
            <span>
              {busy === 'set_pin'
                ? 'MENYIMPAN PIN...'
                : 'UPDATE PIN SEMUA MULTI'}
            </span>
          </button>

          {pinFeedback && (
            <p
              className={`rounded-lg border px-2.5 py-2 text-xs font-medium ${
                pinFeedback.type === 'error'
                  ? 'border-rose-500/30 bg-rose-500/10 text-rose-400'
                  : 'border-emerald-500/30 bg-emerald-500/10 text-emerald-400'
              }`}
            >
              {pinFeedback.text}
            </p>
          )}
        </section>
      </div>

      {/* Right Column: Progress & Transfer Table */}
      <div className="lg:col-span-7">
        <section className={`rounded-xl border p-3.5 sm:p-4 space-y-3 ${theme.cardBg} ${theme.cardBorder}`}>
          <div className="space-y-2">
            <p className={`text-xs sm:text-sm font-medium ${theme.textPrimary}`}>
              {bank.loggedIn && flatRun.statusText === 'Bank belum login.'
                ? `Bank "${bank.username}" siap (Saldo: ${bank.balance}).`
                : flatRun.statusText}
            </p>

            {/* Progress Bar */}
            <div className={`h-2 w-full overflow-hidden rounded-full ${theme.inputBg}`}>
              <div
                className="h-full rounded-full bg-emerald-400 transition-all duration-300"
                style={{ width: `${progressPct}%` }}
              />
            </div>

            {/* Clean Unboxed Metric Strip */}
            <div className={`flex flex-wrap items-center gap-x-3 gap-y-1 font-mono text-xs tabular-nums ${theme.textMuted}`}>
              <span>
                Progress{' '}
                <strong className={theme.textPrimary}>
                  {flatRun.processedCount}/{flatRun.totalCount || displayRows.length}
                </strong>
              </span>
              <span aria-hidden="true">·</span>
              <span>
                Kirim <strong className={theme.textPrimary}>{flatRun.sentCount}</strong>
              </span>
              <span aria-hidden="true">·</span>
              <span>
                Berhasil <strong className="text-emerald-400">{flatRun.successCount}</strong>
              </span>
              <span aria-hidden="true">·</span>
              <span>
                Gagal <strong className="text-rose-400">{flatRun.failCount}</strong>
              </span>
            </div>
          </div>

          {/* Troop Transfer Table */}
          <div className={`overflow-x-auto rounded-lg border ${theme.inputBg} ${theme.cardBorder}`}>
            <table className="w-full text-left text-xs sm:text-sm">
              <thead className={`border-b text-[10px] font-bold uppercase tracking-wider ${theme.cardBorder} ${theme.textMuted}`}>
                <tr>
                  <th className="px-3 py-2.5">WS</th>
                  <th className="px-3 py-2.5">USERNAME</th>
                  <th className="px-3 py-2.5 text-right">SALDO AWAL</th>
                  <th className="px-3 py-2.5 text-right">TARGET</th>
                </tr>
              </thead>
              <tbody className={`divide-y font-mono tabular-nums ${theme.cardBorder}`}>
                {displayRows.length === 0 ? (
                  <tr>
                    <td colSpan={4} className={`px-3 py-6 text-center font-sans text-xs ${theme.textMuted}`}>
                      Daftar kosong. Jalankan FLAT atau EVEN OUT BALANCE TROOP.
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
                                : 'bg-slate-500';
                    return (
                      <tr key={`${row.slotIndex}-${row.username}`}>
                        <td className="px-3 py-2.5">
                          <div className="flex items-center gap-2">
                            <span className={`h-2 w-2 shrink-0 rounded-full ${dotCls}`} />
                            <span>{row.slotIndex}</span>
                          </div>
                        </td>
                        <td className={`px-3 py-2.5 ${theme.textPrimary}`}>
                          <div>{row.username}</div>
                          {row.message && (
                            <div
                              className={`text-[10px] font-sans ${
                                row.status === 'error'
                                  ? 'text-rose-400'
                                  : row.status === 'success'
                                    ? 'text-emerald-400'
                                    : theme.textMuted
                              }`}
                            >
                              {row.message}
                            </div>
                          )}
                        </td>
                        <td className={`px-3 py-2.5 text-right font-semibold ${theme.textPrimary}`}>
                          {row.startBalance}
                        </td>
                        <td className="px-3 py-2.5 text-right font-bold text-emerald-400">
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

