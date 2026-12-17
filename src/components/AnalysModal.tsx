import React, { memo, useState } from 'react';
import { BarChart2, MessageSquare, Send, Terminal, Trash2, X } from 'lucide-react';
import type {
  MigPyAccountState,
  ProtocolLogEntry,
  RoomTextEvent,
  VoteKickRunState,
} from '../types';
import type { UiThemeTokens } from '../lib/themes';
import { apiRequest } from '../lib/api';

interface AnalysModalProps {
  open: boolean;
  onClose: () => void;
  theme: UiThemeTokens;
  roomId: string;
  accounts: MigPyAccountState[];
  roomEvents: RoomTextEvent[];
  voteKickRun: VoteKickRunState;
  kickedTargets: string[];
  logs: ProtocolLogEntry[];
  onNotify: (type: 'success' | 'error', message: string) => void;
}

type ModalTab = 'analys' | 'chat' | 'logs';

export const AnalysModal: React.FC<AnalysModalProps> = memo(({
  open,
  onClose,
  theme,
  roomId,
  accounts,
  roomEvents,
  voteKickRun,
  kickedTargets,
  logs,
  onNotify,
}) => {
  const [tab, setTab] = useState<ModalTab>('analys');
  const [chatMsg, setChatMsg] = useState('');
  const [senderId, setSenderId] = useState('ALL');

  if (!open) return null;

  const readyAccounts = accounts.filter((a) => a.phase === 'ready');

  const handleSendChat = async (e: React.FormEvent) => {
    e.preventDefault();
    const content = chatMsg.trim();
    if (!content) return;
    try {
      const res = await apiRequest<{ sentCount?: number; totalReady?: number }>(
        '/api/rooms/message',
        'POST',
        {
          accountId: senderId,
          roomId: roomId.trim(),
          content,
        }
      );
      setChatMsg('');
      if (senderId === 'ALL') {
        const sent = res.sentCount ?? readyAccounts.length;
        const total = res.totalReady ?? readyAccounts.length;
        onNotify('success', `Pesan terkirim dari ${sent}/${total} socket.`);
      }
    } catch (err) {
      onNotify('error', (err as Error).message);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-3 sm:p-5"
      role="dialog"
      aria-modal="true"
      aria-label="Analisa Duel, Chat & Log Protokol"
    >
      <div
        className={`flex max-h-[90vh] w-full max-w-3xl flex-col overflow-hidden rounded-xl border shadow-lg ${theme.cardBg} ${theme.cardBorder}`}
      >
        {/* Header */}
        <div className={`flex items-center justify-between gap-3 border-b px-4 py-3 ${theme.cardBorder}`}>
          <div className="flex items-center gap-2 overflow-x-auto">
            <button
              type="button"
              onClick={() => setTab('analys')}
              className={`inline-flex min-h-[40px] items-center gap-1.5 rounded-xl px-3.5 text-xs font-bold uppercase tracking-wider whitespace-nowrap shrink-0 ${
                tab === 'analys' ? theme.limeBtn : theme.darkBtn
              }`}
            >
              <BarChart2 className="h-3.5 w-3.5" />
              <span>Analys</span>
            </button>
            <button
              type="button"
              onClick={() => setTab('chat')}
              className={`inline-flex min-h-[40px] items-center gap-1.5 rounded-xl px-3.5 text-xs font-bold uppercase tracking-wider whitespace-nowrap shrink-0 ${
                tab === 'chat' ? theme.limeBtn : theme.darkBtn
              }`}
            >
              <MessageSquare className="h-3.5 w-3.5" />
              <span>Chat ({roomEvents.length})</span>
            </button>
            <button
              type="button"
              onClick={() => setTab('logs')}
              className={`inline-flex min-h-[40px] items-center gap-1.5 rounded-xl px-3.5 text-xs font-bold uppercase tracking-wider whitespace-nowrap shrink-0 ${
                tab === 'logs' ? theme.limeBtn : theme.darkBtn
              }`}
            >
              <Terminal className="h-3.5 w-3.5" />
              <span>Log v4 ({logs.length})</span>
            </button>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Tutup modal analys"
            className={`inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-xl ${theme.darkBtn}`}
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Body */}
        <div className="flex-1 overflow-y-auto p-4 sm:p-5 space-y-4">
          {tab === 'analys' && (
            <>
              <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
                <div className={`rounded-xl border p-3 ${theme.inputBg} ${theme.cardBorder}`}>
                  <p className="text-[11px] font-semibold uppercase text-slate-400">Votes Sent</p>
                  <p className="mt-1 font-mono text-xl font-bold tabular-nums text-rose-400">
                    {voteKickRun.sent}
                  </p>
                </div>
                <div className={`rounded-xl border p-3 ${theme.inputBg} ${theme.cardBorder}`}>
                  <p className="text-[11px] font-semibold uppercase text-slate-400">Sukses</p>
                  <p className="mt-1 font-mono text-xl font-bold tabular-nums text-emerald-400">
                    {voteKickRun.succeeded}
                  </p>
                </div>
                <div className={`rounded-xl border p-3 ${theme.inputBg} ${theme.cardBorder}`}>
                  <p className="text-[11px] font-semibold uppercase text-slate-400">Gagal</p>
                  <p className="mt-1 font-mono text-xl font-bold tabular-nums text-amber-400">
                    {voteKickRun.failed}
                  </p>
                </div>
                <div className={`rounded-xl border p-3 ${theme.inputBg} ${theme.cardBorder}`}>
                  <p className="text-[11px] font-semibold uppercase text-slate-400">Loop</p>
                  <p className="mt-1 font-mono text-xl font-bold tabular-nums">
                    {voteKickRun.currentLoop}/{voteKickRun.totalLoops}
                  </p>
                </div>
              </div>

              {voteKickRun.lastResult && (
                <div className={`rounded-xl border px-3.5 py-2.5 text-xs ${theme.inputBg} ${theme.cardBorder}`}>
                  Status: <span className="font-semibold">{voteKickRun.lastResult}</span>
                </div>
              )}

              <div>
                <h3 className="mb-2 text-xs font-bold uppercase tracking-wider text-slate-400">
                  Telemetri Socket UDP ({readyAccounts.length}/{accounts.length} Ready)
                </h3>
                <div className={`overflow-x-auto rounded-xl border ${theme.cardBorder}`}>
                  <table className="w-full text-left text-xs">
                    <thead className="border-b border-white/10 text-[11px] uppercase text-slate-400">
                      <tr>
                        <th className="px-3 py-2.5">Username</th>
                        <th className="px-3 py-2.5">Phase</th>
                        <th className="px-3 py-2.5">Ping</th>
                        <th className="px-3 py-2.5">Kicks</th>
                        <th className="px-3 py-2.5">Room</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-white/5 font-mono tabular-nums">
                      {accounts.length === 0 ? (
                        <tr>
                          <td colSpan={5} className="px-3 py-4 text-center text-slate-500 font-sans">
                            Belum ada akun login.
                          </td>
                        </tr>
                      ) : (
                        accounts.map((acc) => (
                          <tr key={acc.id}>
                            <td className="px-3 py-2 font-semibold">{acc.username}</td>
                            <td className="px-3 py-2">
                              <span
                                className={
                                  acc.phase === 'ready'
                                    ? 'text-emerald-400'
                                    : acc.phase === 'error'
                                      ? 'text-rose-400'
                                      : 'text-amber-300'
                                }
                              >
                                {acc.phase}
                              </span>
                            </td>
                            <td className="px-3 py-2">
                              {acc.latencyMs !== null ? `${acc.latencyMs}ms` : '-'}
                            </td>
                            <td className="px-3 py-2">{acc.kicksSent}</td>
                            <td className="px-3 py-2">{acc.activeRoom || '-'}</td>
                          </tr>
                        ))
                      )}
                    </tbody>
                  </table>
                </div>
              </div>

              {kickedTargets.length > 0 && (
                <div>
                  <h3 className="mb-2 text-xs font-bold uppercase tracking-wider text-slate-400">
                    Riwayat Target Terkick ({kickedTargets.length})
                  </h3>
                  <div className="flex flex-wrap gap-2">
                    {kickedTargets.map((target) => (
                      <span
                        key={target}
                        className="rounded-lg border border-rose-500/30 bg-rose-500/10 px-2.5 py-1 font-mono text-xs text-rose-300"
                      >
                        {target}
                      </span>
                    ))}
                  </div>
                </div>
              )}
            </>
          )}

          {tab === 'chat' && (
            <div className="flex h-[55vh] flex-col gap-3">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-semibold text-slate-400">
                  Stream Room: <span className="font-mono text-slate-200">{roomId || '-'}</span>
                </span>
                <button
                  type="button"
                  onClick={() => void apiRequest('/api/rooms/events/clear', 'POST')}
                  className={`inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs ${theme.darkBtn}`}
                >
                  <Trash2 className="h-3.5 w-3.5" />
                  <span>Bersihkan</span>
                </button>
              </div>
              <div
                className={`flex-1 overflow-y-auto rounded-xl border p-3 space-y-2 text-xs migsock-list-opt ${theme.inputBg} ${theme.cardBorder}`}
              >
                {roomEvents.length === 0 ? (
                  <p className="py-8 text-center text-slate-500">
                    Belum ada pesan atau event room UDP.
                  </p>
                ) : (
                  roomEvents.map((ev) => (
                    <div key={ev.id} className="leading-relaxed">
                      <span className="font-mono text-[10px] text-slate-500 mr-2">
                        {new Date(ev.timestamp).toLocaleTimeString('id-ID', { hour12: false })}
                      </span>
                      <span
                        className={`font-semibold mr-1.5 ${
                          ev.action === 'error'
                            ? 'text-rose-400'
                            : ev.action === 'kicked'
                              ? 'text-amber-400'
                              : ev.action === 'joined'
                                ? 'text-emerald-400'
                                : 'text-sky-400'
                        }`}
                      >
                        {ev.username}
                      </span>
                      <span className="text-slate-200 break-words">{ev.text}</span>
                    </div>
                  ))
                )}
              </div>
              <form onSubmit={handleSendChat} className="flex items-center gap-2">
                <select
                  value={senderId}
                  onChange={(e) => setSenderId(e.target.value)}
                  className={`min-h-[44px] rounded-xl border px-2.5 text-xs outline-none ${theme.inputBg} ${theme.inputBorder}`}
                >
                  <option value="ALL">Semua Ready</option>
                  {readyAccounts.map((acc) => (
                    <option key={acc.id} value={acc.id}>
                      {acc.username}
                    </option>
                  ))}
                </select>
                <input
                  type="text"
                  value={chatMsg}
                  onChange={(e) => setChatMsg(e.target.value)}
                  placeholder="Kirim pesan atau /kick target..."
                  className={`min-h-[44px] flex-1 rounded-xl border px-3 text-xs outline-none focus:border-[#D6F943] ${theme.inputBg} ${theme.inputBorder}`}
                />
                <button
                  type="submit"
                  className={`inline-flex min-h-[44px] items-center gap-1.5 rounded-xl px-4 text-xs font-bold uppercase ${theme.limeBtn}`}
                >
                  <Send className="h-3.5 w-3.5" />
                  <span>Kirim</span>
                </button>
              </form>
            </div>
          )}

          {tab === 'logs' && (
            <div className="flex h-[55vh] flex-col gap-3">
              <div className="flex items-center justify-between">
                <span className="text-xs text-slate-400">
                  Jejak Paket MigPy v4 Protobuf &amp; REST
                </span>
                <button
                  type="button"
                  onClick={() => void apiRequest('/api/logs/clear', 'POST')}
                  className={`inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs ${theme.darkBtn}`}
                >
                  <Trash2 className="h-3.5 w-3.5" />
                  <span>Reset Log</span>
                </button>
              </div>
              <div
                className={`flex-1 overflow-y-auto rounded-xl border p-3 space-y-2 font-mono text-[11px] migsock-list-opt ${theme.inputBg} ${theme.cardBorder}`}
              >
                {logs.length === 0 ? (
                  <p className="py-8 text-center font-sans text-slate-500">Belum ada log.</p>
                ) : (
                  logs.slice(0, 100).map((log) => (
                    <div key={log.id} className="border-b border-white/5 pb-1.5">
                      <div className="flex items-center justify-between gap-2">
                        <span
                          className={
                            log.direction === 'send'
                              ? 'text-[#D6F943]'
                              : log.direction === 'recv'
                                ? 'text-emerald-400'
                                : log.direction === 'rest'
                                  ? 'text-sky-400'
                                  : 'text-amber-300'
                          }
                        >
                          [{log.direction.toUpperCase()}] {log.frameType}{' '}
                          {log.opcodeHex ? `(${log.opcodeHex})` : ''}
                        </span>
                        <span className="text-slate-500">{log.username}</span>
                      </div>
                      <pre className="mt-1 overflow-x-auto whitespace-pre-wrap break-all text-slate-400">
                        {JSON.stringify(log.payload)}
                      </pre>
                    </div>
                  ))
                )}
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}, (prev, next) => !prev.open && !next.open);
