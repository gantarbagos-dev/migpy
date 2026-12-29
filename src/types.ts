export type UiThemeId =
  | 'midnight'
  | 'obsidian'
  | 'slate'
  | 'emerald'
  | 'crimson'
  | 'ocean'
  | 'amethyst'
  | 'daylight'
  | 'nordic'
  | 'sand'
  | 'mint'
  | 'blossom'
  | 'lavender'
  | 'paper';

export type MigPySessionPhase =
  | 'disconnected'
  | 'rest_logging_in'
  | 'udp_hello'
  | 'udp_challenge'
  | 'udp_hello_ok'
  | 'ready'
  | 'reconnecting'
  | 'error';

export interface MigPyEndpointConfig {
  restBaseUrl: string;
  udpHost: string;
  udpPort: number;
  authTimeoutMs: number;
  authMaxRetries: number;
  heartbeatIntervalMs: number;
  watchdogCheckMs: number;
  watchdogTimeoutMs: number;
  joinTimeoutMs: number;
}

export interface MigPyAccountProfile {
  level?: number;
  credits?: number;
  avatar?: string;
  presence?: string;
  role?: string;
  extra?: Record<string, unknown>;
}

export interface MigPyAccountState {
  id: string;
  slotIndex: number | null;
  username: string;
  invisible: boolean;
  phase: MigPySessionPhase;
  hasToken: boolean;
  hasRefreshToken: boolean;
  tokenExpiresAtMs: number | null;
  udpSessionId: string | null;
  joinedRooms: string[];
  activeRoom: string | null;
  balance: number;
  lastError: string | null;
  lastErrorCode: string | null;
  lastPingSentAt: string | null;
  lastPongAt: string | null;
  lastIncomingAtMs: number | null;
  latencyMs: number | null;
  rttMinMs?: number | null;
  rttAvgMs?: number | null;
  jitterMs?: number | null;
  clockSkewMs?: number | null;
  packetLossPct?: number | null;
  reconnectAttempt: number;
  authRetryCount: number;
  autoReconnect: boolean;
  cooldownUntilByRoom: Record<string, number>;
  profile: MigPyAccountProfile | null;
  messagesSent: number;
  kicksSent: number;
  connectedAt: string | null;
}

export interface RoomParticipant {
  username: string;
  role?: string | number;
  level?: number;
  status?: string;
  badge?: string;
}

export interface RoomDetails {
  roomId: string;
  roomName: string;
  owner: string;
  description: string;
  users: RoomParticipant[];
  updatedAt: string;
  queriedBy: string;
}

export interface RoomTextEvent {
  id: string;
  timestamp: string;
  roomId: string;
  action: 'message' | 'joined' | 'left' | 'kicked' | 'error' | 'system';
  username: string;
  text: string;
  messageId?: string;
  replyToId?: string;
  replyToSender?: string;
  replyToContent?: string;
  receivedBy: string;
  errorCode?: string;
}

export interface ProtocolLogEntry {
  id: string;
  timestamp: string;
  direction: 'send' | 'recv' | 'system' | 'rest';
  accountId: string;
  username: string;
  channel: 'REST' | 'UDP' | 'APP_FRAME' | 'SLASH_CMD' | 'SYSTEM';
  opcodeHex?: string;
  frameType: string;
  payload: unknown;
}

export type TargetOrder = 'ascending' | 'descending' | 'random';
export type KickMethod = 'burst';

export interface VoteKickConfig {
  roomId: string;
  timerKickAllMs: number;
  kickLimitPerSec: number;
  delaySocketMs: number;
  delayTargetMs: number;
  delayMs: number;
  loopCount: number;
  targetOrder: TargetOrder;
  kickMethod: KickMethod;
  targets: string[];
  whitelist: string[];
  suicideEnabled?: boolean;
  suicideCount?: number;
  autoKickLoop?: boolean;
  autoDelay?: boolean;
}

export interface VoteKickRunState {
  running: boolean;
  sent: number;
  succeeded: number;
  failed: number;
  currentLoop: number;
  totalLoops: number;
  startedAt: string | null;
  lastResult: string | null;
}

export interface BankAccountState {
  loggedIn: boolean;
  username: string;
  balance: number;
  lastError: string | null;
}

export interface FlatTransferRow {
  slotIndex: number;
  username: string;
  startBalance: number;
  targetBalance: number;
  status: 'idle' | 'pending' | 'success' | 'skipped' | 'error';
  message?: string;
}

export interface FlatRunState {
  running: boolean;
  statusText: string;
  totalCount: number;
  processedCount: number;
  sentCount: number;
  successCount: number;
  failCount: number;
  rows: FlatTransferRow[];
}

export type FloodMode = 'flood' | 'rollflood' | 'fastroll';

export interface FloodRunState {
  running: boolean;
  mode: FloodMode | null;
  roomId: string;
  delayFloodMs: number;
  delayFastrollMs: number;
  delayRollfloodMs: number;
  sentCount: number;
  failedCount: number;
  currentLoop: number;
  currentLineIndex: number;
  statusText: string;
  startedAt: string | null;
}

export interface VoteTimerState {
  runSeq: number;
  awaitingReset: boolean;
  running: boolean;
  initialMs: number;
  remainingMs: number;
  detectedLagMs: number;
  oneWayLeadMs?: number;
  clockSkewMs?: number;
  serverDeadlineMs: number | null;
  updatedAtServerMs: number;
  source: 'manual' | 'server_vote' | 'reset';
  triggeredKickAll: boolean;
  detectedRoomId: string | null;
  detectedTarget: string | null;
  lastEventText: string | null;
}

export interface KickSyncMetrics {
  rttMs: number | null;
  minRttMs: number | null;
  jitterMs: number | null;
  oneWayMs: number;
  jitterLeadMs?: number;
  leadMs?: number;
  skewMs: number;
  skewSamples: number;
  source: 'pong' | 'packet' | 'none';
  updatedAtMs: number | null;
  lossPct?: number | null;
  udpSendErrors?: number;
}

export interface GuardBanRunState {
  running: boolean;
  action: 'ban' | 'unban' | null;
  roomId: string;
  totalCount: number;
  sentCount: number;
  failedCount: number;
  currentTarget: string | null;
  statusText: string;
}

export interface GuardState {
  loggedIn: boolean;
  username: string;
  phase: MigPySessionPhase;
  activeRoom: string | null;
  joinedRooms: string[];
  latencyMs: number | null;
  lastError: string | null;
  roomId: string;
  kickDelayMs: number;
  roomUsers: RoomParticipant[];
  targets: string[];
  filters: string[];
  autoListingUsers?: boolean;
  autoKickOnEnter: boolean;
  banRun?: GuardBanRunState;
}

export interface MigPyEngineSnapshot {
  engineInstanceId: string;
  snapshotSeq: number;
  serverTimeMs: number;
  config: MigPyEndpointConfig;
  accounts: MigPyAccountState[];
  rooms: Record<string, RoomDetails>;
  roomEvents: RoomTextEvent[];
  voteKickConfig: VoteKickConfig;
  voteKickRun: VoteKickRunState;
  voteTimer: VoteTimerState;
  kickSync?: KickSyncMetrics;
  kickedTargets: string[];
  bank: BankAccountState;
  flatRun: FlatRunState;
  floodRun: FloodRunState;
  guard: GuardState;
  logs: ProtocolLogEntry[];
}
