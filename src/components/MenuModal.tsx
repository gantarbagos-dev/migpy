import React, { useState } from 'react';
import { KeyRound, Server, Shield, X } from 'lucide-react';
import type { MigPyAccountState, MigPyEndpointConfig } from '../types';
import type { UiThemeTokens } from '../lib/themes';
import { apiRequest } from '../lib/api';

interface MenuModalProps {
  open: boolean;
  onClose: () => void;
  theme: UiThemeTokens;
  config: MigPyEndpointConfig;
  accounts: MigPyAccountState[];
  whitelist: string[];
  deviceLockEnabled: boolean;
  onToggleDeviceLock: (enabled: boolean) => void;
  onNotify: (type: 'success' | 'error', message: string) => void;
}

export const MenuModal: React.FC<MenuModalProps> = ({
  open,
  onClose,
  theme,
  config,
  accounts,
  whitelist,
  deviceLockEnabled,
  onToggleDeviceLock,
  onNotify,
}) => {
  const [restBaseUrl, setRestBaseUrl] = useState(config.restBaseUrl);
  const [udpHost, setUdpHost] = useState(config.udpHost);
  const [udpPort, setUdpPort] = useState(String(config.udpPort));
  const [authTimeoutMs, setAuthTimeoutMs] = useState(String(config.authTimeoutMs));
  const [whitelistText, setWhitelistText] = useState(whitelist.join(', '));
  const [pinTarget, setPinTarget] = useState<string>('bank');
  const [pinPassword, setPinPassword] = useState('');
  const [newPin, setNewPin] = useState('');
  const [busy, setBusy] = useState(false);

  if (!open) return null;

  const handleSaveConfig = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    try {
      await apiRequest('/api/config', 'POST', {
        restBaseUrl: restBaseUrl.trim(),
        udpHost: udpHost.trim(),
        udpPort: Number(udpPort) || 9191,
        authTimeoutMs: Number(authTimeoutMs) || 10000,
      });
      const cleanedWhitelist = whitelistText
        .split(/[\n,]+/)
        .map((s) => s.trim())
        .filter(Boolean);
      await apiRequest('/api/votekick/config', 'POST', { whitelist: cleanedWhitelist });
      onNotify('success', 'Konfigurasi endpoint dan Lock Username disimpan.');
      onClose();
    } catch (err) {
      onNotify('error', (err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const handleSetPin = async () => {
    if (!pinPassword || !newPin.trim()) {
      onNotify('error', 'Masukkan password akun dan PIN baru.');
      return;
    }
    setBusy(true);
    try {
      await apiRequest('/api/bank/pin', 'POST', {
        target: pinTarget,
        password: pinPassword,
        newPin: newPin.trim(),
      });
      setPinPassword('');
      setNewPin('');
      onNotify('success', 'PIN transfer berhasil diperbarui.');
    } catch (err) {
      onNotify('error', (err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4 backdrop-blur-sm"
      role="dialog"
      aria-modal="true"
      aria-label="Kelola Lock Username, Device & Endpoint"
    >
      <div
        className={`w-full max-w-lg max-h-[90vh] overflow-y-auto rounded-2xl border p-5 shadow-2xl ${theme.cardBg} ${theme.cardBorder}`}
      >
        <div className="flex items-center justify-between gap-3 border-b border-white/10 pb-3.5">
          <div className="flex items-center gap-2.5">
            <Shield className="h-5 w-5 text-[#D6F943]" />
            <h2 className="font-display text-base font-bold">
              Kelola Lock Username, Device &amp; Endpoint
            </h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Tutup menu"
            className={`inline-flex h-10 w-10 items-center justify-center rounded-xl ${theme.darkBtn}`}
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <form onSubmit={handleSaveConfig} className="mt-4 space-y-5">
          <div className="space-y-3">
            <div className="flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-slate-400">
              <Server className="h-3.5 w-3.5 text-sky-400" />
              <span>Gateway &amp; REST API (MigPy v4)</span>
            </div>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <label className="block space-y-1.5 sm:col-span-2">
                <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">
                  REST Base URL
                </span>
                <input
                  type="text"
                  value={restBaseUrl}
                  onChange={(e) => setRestBaseUrl(e.target.value)}
                  className={`min-h-[44px] w-full rounded-xl border px-3.5 text-sm font-mono outline-none focus:border-[#D6F943] ${theme.inputBg} ${theme.inputBorder}`}
                />
              </label>
              <label className="block space-y-1.5">
                <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">
                  UDP Host
                </span>
                <input
                  type="text"
                  value={udpHost}
                  onChange={(e) => setUdpHost(e.target.value)}
                  className={`min-h-[44px] w-full rounded-xl border px-3.5 text-sm font-mono outline-none focus:border-[#D6F943] ${theme.inputBg} ${theme.inputBorder}`}
                />
              </label>
              <div className="grid grid-cols-2 gap-2.5">
                <label className="block space-y-1.5">
                  <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">
                    UDP Port
                  </span>
                  <input
                    type="number"
                    value={udpPort}
                    onChange={(e) => setUdpPort(e.target.value)}
                    className={`min-h-[44px] w-full rounded-xl border px-3 text-sm font-mono tabular-nums outline-none focus:border-[#D6F943] ${theme.inputBg} ${theme.inputBorder}`}
                  />
                </label>
                <label className="block space-y-1.5">
                  <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">
                    Timeout (ms)
                  </span>
                  <input
                    type="number"
                    value={authTimeoutMs}
                    onChange={(e) => setAuthTimeoutMs(e.target.value)}
                    className={`min-h-[44px] w-full rounded-xl border px-3 text-sm font-mono tabular-nums outline-none focus:border-[#D6F943] ${theme.inputBg} ${theme.inputBorder}`}
                  />
                </label>
              </div>
            </div>
          </div>

          <div className="space-y-3 border-t border-white/10 pt-4">
            <label className="flex cursor-pointer items-center justify-between gap-3 rounded-xl border border-white/10 px-3.5 py-3">
              <div>
                <p className="text-sm font-semibold">Lock Device &amp; Konfigurasi Lokal</p>
                <p className="text-xs text-slate-400">
                  Simpan daftar troop dan setelan perangkat di browser ini
                </p>
              </div>
              <input
                type="checkbox"
                checked={deviceLockEnabled}
                onChange={(e) => onToggleDeviceLock(e.target.checked)}
                className="h-5 w-5 accent-[#D6F943]"
              />
            </label>

            <label className="block space-y-1.5">
              <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">
                Lock / Whitelist Username (Dipisahkan Koma)
              </span>
              <textarea
                rows={2}
                value={whitelistText}
                onChange={(e) => setWhitelistText(e.target.value)}
                placeholder="username1, username2 (kebal vote-kick)"
                className={`w-full rounded-xl border p-3 text-sm font-mono outline-none focus:border-[#D6F943] ${theme.inputBg} ${theme.inputBorder}`}
              />
            </label>
          </div>

          <div className="space-y-3 border-t border-white/10 pt-4">
            <div className="flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-slate-400">
              <KeyRound className="h-3.5 w-3.5 text-emerald-400" />
              <span>Atur PIN Transfer (/v1/transfer/pin)</span>
            </div>
            <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
              <select
                value={pinTarget}
                onChange={(e) => setPinTarget(e.target.value)}
                className={`min-h-[44px] rounded-xl border px-3 text-xs font-medium outline-none ${theme.inputBg} ${theme.inputBorder}`}
              >
                <option value="bank">Akun Bank</option>
                {accounts
                  .filter((a) => a.hasToken)
                  .map((acc) => (
                    <option key={acc.id} value={acc.id}>
                      {acc.username}
                    </option>
                  ))}
              </select>
              <input
                type="password"
                value={pinPassword}
                onChange={(e) => setPinPassword(e.target.value)}
                placeholder="Password akun"
                className={`min-h-[44px] rounded-xl border px-3 text-xs outline-none ${theme.inputBg} ${theme.inputBorder}`}
              />
              <input
                type="password"
                value={newPin}
                onChange={(e) => setNewPin(e.target.value)}
                placeholder="PIN baru (6 digit)"
                className={`min-h-[44px] rounded-xl border px-3 text-xs font-mono outline-none ${theme.inputBg} ${theme.inputBorder}`}
              />
            </div>
            <button
              type="button"
              disabled={busy}
              onClick={() => void handleSetPin()}
              className={`min-h-[42px] w-full rounded-xl text-xs font-bold uppercase tracking-wider disabled:opacity-50 ${theme.darkBtn}`}
            >
              Update PIN Transfer
            </button>
          </div>

          <div className="flex items-center gap-3 border-t border-white/10 pt-4">
            <button
              type="button"
              onClick={onClose}
              className={`min-h-[46px] flex-1 rounded-xl text-xs font-bold uppercase tracking-wider ${theme.darkBtn}`}
            >
              Batal
            </button>
            <button
              type="submit"
              disabled={busy}
              className={`min-h-[46px] flex-1 rounded-xl text-xs font-bold uppercase tracking-wider disabled:opacity-50 ${theme.limeBtn}`}
            >
              Simpan Pengaturan
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};
