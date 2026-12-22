import crypto from 'node:crypto';

/**
 * MigPy v4 UDP Protocol Opcodes (matches migpy_demo_5200e7fa.py & Kotlin GatewayClient)
 */
export const MIGPY_OPCODES = {
  HELLO: 1, // 0x01
  HELLO_PROOF: 2, // 0x02
  OP_PING: 3, // 0x03
  OP_JOIN: 5, // 0x05
  OP_LEAVE: 6, // 0x06
  OP_ROOM_MESSAGE: 7, // 0x07
  OP_APP_FRAME: 0x0c, // 12
  OP_SLASH_COMMAND: 0x0e, // 14
  OP_KICK: 15, // 0x0F
  OP_HEARTBEAT: 0x10, // 16
  CHALLENGE: 129, // 0x81
  HELLO_OK: 130, // 0x82
  OP_PONG: 131, // 0x83
  OP_ERROR: 132, // 0x84
  OP_ROOM_EVENT: 133, // 0x85
  OP_ROOM_STATE: 137, // 0x89
  OP_APP_EVENT: 138, // 0x8A
  OP_KICK_VOTE_STATUS: 139, // 0x8B
  OP_KICK_RESULT: 140, // 0x8C
} as const;

export const OPCODE_NAMES: Record<number, string> = {
  1: 'OP_HELLO',
  2: 'OP_HELLO_PROOF',
  3: 'OP_PING',
  5: 'OP_JOIN',
  6: 'OP_LEAVE',
  7: 'OP_ROOM_MESSAGE',
  12: 'OP_APP_FRAME',
  14: 'OP_SLASH_COMMAND',
  15: 'OP_KICK',
  16: 'OP_HEARTBEAT',
  129: 'OP_CHALLENGE',
  130: 'OP_HELLO_OK',
  131: 'OP_PONG',
  132: 'OP_ERROR',
  133: 'OP_ROOM_EVENT',
  137: 'OP_ROOM_STATE',
  138: 'OP_APP_EVENT',
  139: 'OP_KICK_VOTE_STATUS',
  140: 'OP_KICK_RESULT',
};

// UdpCapabilities: APP_EVENT_PROTOBUF (1 << 8) | HEARTBEAT_PROTOBUF (1 << 9) = 768
export const UDP_CAPABILITIES = (1 << 8) | (1 << 9);

export function formatOpcodeHex(opcode: number): string {
  return `0x${opcode.toString(16).toUpperCase().padStart(2, '0')}`;
}

export function encodeVarint(value: number | bigint): Buffer {
  const bytes: number[] = [];
  let v = typeof value === 'bigint' ? value : BigInt(Math.max(0, Math.floor(value)));
  if (v < 0n) v = 0n;
  while (v >= 0x80n) {
    bytes.push(Number((v & 0x7fn) | 0x80n));
    v >>= 7n;
  }
  bytes.push(Number(v & 0x7fn));
  return Buffer.from(bytes);
}

export function decodeVarintBig(
  buf: Buffer,
  offset: number
): { value: bigint; nextOffset: number } | null {
  let result = 0n;
  let shift = 0n;
  let pos = offset;
  while (pos < buf.length) {
    const byte = buf[pos++];
    result |= BigInt(byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) {
      return { value: result, nextOffset: pos };
    }
    shift += 7n;
    if (shift > 70n) return null;
  }
  return null;
}

export function encodeVarintField(fieldNumber: number, value: number | bigint): Buffer {
  const tag = (fieldNumber << 3) | 0;
  return Buffer.concat([encodeVarint(tag), encodeVarint(value)]);
}

export function encodeBytesField(fieldNumber: number, value: Buffer): Buffer {
  const tag = (fieldNumber << 3) | 2;
  return Buffer.concat([encodeVarint(tag), encodeVarint(value.length), value]);
}

export function encodeStringField(fieldNumber: number, value: string): Buffer {
  return encodeBytesField(fieldNumber, Buffer.from(value, 'utf8'));
}

export interface DecodedProtobufEntry {
  fieldNumber: number;
  wireType: number;
  varint?: bigint;
  bytes?: Buffer;
}

export function decodeProtobufEntries(buf: Buffer): DecodedProtobufEntry[] {
  const entries: DecodedProtobufEntry[] = [];
  let pos = 0;
  while (pos < buf.length) {
    const tagRes = decodeVarintBig(buf, pos);
    if (!tagRes) break;
    pos = tagRes.nextOffset;
    const tagNum = Number(tagRes.value);
    const fieldNumber = tagNum >>> 3;
    const wireType = tagNum & 0x07;
    if (fieldNumber <= 0) break;

    if (wireType === 0) {
      const valRes = decodeVarintBig(buf, pos);
      if (!valRes) break;
      pos = valRes.nextOffset;
      entries.push({ fieldNumber, wireType, varint: valRes.value });
    } else if (wireType === 2) {
      const lenRes = decodeVarintBig(buf, pos);
      if (!lenRes) break;
      pos = lenRes.nextOffset;
      const len = Number(lenRes.value);
      if (!Number.isFinite(len) || len < 0 || pos + len > buf.length) break;
      const bytes = buf.subarray(pos, pos + len);
      pos += len;
      entries.push({ fieldNumber, wireType, bytes });
    } else if (wireType === 1) {
      if (pos + 8 > buf.length) break;
      entries.push({ fieldNumber, wireType, bytes: buf.subarray(pos, pos + 8) });
      pos += 8;
    } else if (wireType === 5) {
      if (pos + 4 > buf.length) break;
      entries.push({ fieldNumber, wireType, bytes: buf.subarray(pos, pos + 4) });
      pos += 4;
    } else {
      break;
    }
  }
  return entries;
}

export function parseProtobufMap(buf: Buffer): Record<number, bigint | Buffer> {
  const out: Record<number, bigint | Buffer> = {};
  for (const entry of decodeProtobufEntries(buf)) {
    if (entry.wireType === 0 && entry.varint !== undefined) {
      out[entry.fieldNumber] = entry.varint;
    } else if (entry.bytes !== undefined) {
      out[entry.fieldNumber] = entry.bytes;
    }
  }
  return out;
}

/**
 * Envelope v4 (migpy.chat.v1.Envelope) exact layout:
 * - Field 1: version (4)
 * - Field 2: opcode
 * - Field 3: flags (1=RELIABLE, 0=UNRELIABLE)
 * - Field 4: session_id (uint64)
 * - Field 5: sequence
 * - Field 6: ack
 * - Field 7: timestamp (unix sec)
 * - Field 8: auth_tag (ALWAYS written, even empty)
 * - Field 9: routing_token (optional)
 * - Field 10..29: body
 */
export function encodeEnvelopeV4(params: {
  version?: number;
  opcode: number;
  flags: number;
  sessionId: bigint;
  sequence: number;
  ack: number;
  timestamp: number;
  authTag: Buffer;
  bodyFieldNumber: number;
  bodyBytes: Buffer;
  routingToken?: Buffer;
}): Buffer {
  const parts: Buffer[] = [
    encodeVarintField(1, params.version ?? 4),
    encodeVarintField(2, params.opcode),
    encodeVarintField(3, params.flags),
    encodeVarintField(4, params.sessionId),
    encodeVarintField(5, params.sequence),
    encodeVarintField(6, params.ack),
    encodeVarintField(7, params.timestamp),
    encodeBytesField(8, params.authTag),
  ];
  if (params.routingToken && params.routingToken.length > 0) {
    parts.push(encodeBytesField(9, params.routingToken));
  }
  parts.push(encodeBytesField(params.bodyFieldNumber, params.bodyBytes));
  return Buffer.concat(parts);
}

/**
 * ChatRoutingToken (Field 9 Envelope):
 * - Field 1: version = 1
 * - Field 2: session_id (uint64)
 * - Field 3: user_id (string)
 * - Field 4: room_id (string, optional)
 * - Field 5: issued_at_unix_ms (uint64)
 * - Field 6: expires_at_unix_ms (uint64, +300s)
 * - Field 7: signature = HMAC-SHA256(key, field1..6)[:16]
 */
export function encodeRoutingToken(params: {
  sessionId: bigint;
  userId: string;
  roomId: string;
  sessionKey: Buffer | null;
}): Buffer {
  if (!params.sessionId || !params.userId || !params.sessionKey || params.sessionKey.length === 0) {
    return Buffer.alloc(0);
  }
  const nowMs = BigInt(Date.now());
  const expiresMs = nowMs + 300_000n;

  const parts: Buffer[] = [
    encodeVarintField(1, 1),
    encodeVarintField(2, params.sessionId),
    encodeStringField(3, params.userId),
  ];
  if (params.roomId) {
    parts.push(encodeStringField(4, params.roomId));
  }
  parts.push(encodeVarintField(5, nowMs));
  parts.push(encodeVarintField(6, expiresMs));

  const body = Buffer.concat(parts);
  const sig = crypto.createHmac('sha256', params.sessionKey).update(body).digest().subarray(0, 16);
  return Buffer.concat([body, encodeBytesField(7, sig)]);
}

const EMPTY_AUTH_TAG_FIELD = Buffer.from([0x42, 0x00]); // field 8, bytes, len 0
const AUTH_TAG_FIELD_HEADER = Buffer.from([0x42, 0x10]); // field 8, bytes, len 16

export function buildAuthenticatedEnvelopeV4(params: {
  sessionKey: Buffer;
  opcode: number;
  reliable: boolean;
  sessionId: bigint;
  sequence: number;
  ack?: number;
  userId: string;
  roomId: string;
  bodyFieldNumber: number;
  bodyBytes: Buffer;
  routingToken?: Buffer;
}): Buffer {
  const flags = params.reliable ? 1 : 0;
  const ack = params.ack ?? 0;
  const timestamp = Math.floor(Date.now() / 1000);
  const routingToken =
    params.routingToken && params.routingToken.length > 0
      ? params.routingToken
      : encodeRoutingToken({
          sessionId: params.sessionId,
          userId: params.userId,
          roomId: params.roomId,
          sessionKey: params.sessionKey,
        });
  const prefix = Buffer.concat([
    encodeVarintField(1, 4),
    encodeVarintField(2, params.opcode),
    encodeVarintField(3, flags),
    encodeVarintField(4, params.sessionId),
    encodeVarintField(5, params.sequence),
    encodeVarintField(6, ack),
    encodeVarintField(7, timestamp),
  ]);
  const bodyField = encodeBytesField(params.bodyFieldNumber, params.bodyBytes);
  const suffix =
    routingToken.length > 0
      ? Buffer.concat([encodeBytesField(9, routingToken), bodyField])
      : bodyField;
  const tag = crypto
    .createHmac('sha256', params.sessionKey)
    .update(prefix)
    .update(EMPTY_AUTH_TAG_FIELD)
    .update(suffix)
    .digest()
    .subarray(0, 16);
  return Buffer.concat([prefix, AUTH_TAG_FIELD_HEADER, tag, suffix]);
}

// Body Encoders (matching migpy_demo_5200e7fa.py)
export function encodeHelloBody(token: string, nonce: Buffer, capabilities = UDP_CAPABILITIES): Buffer {
  return Buffer.concat([
    encodeBytesField(1, Buffer.from(token, 'utf8')),
    encodeBytesField(2, nonce),
    encodeVarintField(3, capabilities),
  ]);
}

export function encodeHelloProofBody(
  cookie: Buffer,
  nonce: Buffer,
  token: string,
  capabilities = UDP_CAPABILITIES
): Buffer {
  return Buffer.concat([
    encodeBytesField(1, cookie),
    encodeBytesField(2, nonce),
    encodeBytesField(3, Buffer.from(token, 'utf8')),
    encodeVarintField(4, capabilities),
  ]);
}

export function encodePingBody(nonce: Buffer): Buffer {
  return encodeBytesField(1, nonce);
}

export function encodeRoomRefBody(roomId: string): Buffer {
  return encodeStringField(1, roomId);
}

export function encodeWireMessageBody(text: string): Buffer {
  const msgId = crypto.randomBytes(16);
  const clientMsgId = crypto.randomBytes(16);
  const contentBytes = Buffer.from(text, 'utf8');
  return Buffer.concat([
    encodeBytesField(1, msgId),
    encodeBytesField(2, clientMsgId),
    encodeVarintField(3, 1), // contentType = 1 (Text)
    encodeVarintField(4, 0), // flags = 0
    encodeBytesField(5, contentBytes),
  ]);
}

export function encodeRoomMessageBody(roomId: string, text: string): Buffer {
  const wireMsg = encodeWireMessageBody(text);
  return Buffer.concat([encodeStringField(1, roomId), encodeBytesField(2, wireMsg)]);
}

export function encodeKickCommandBody(params: {
  roomId: string;
  target: string;
  initiator?: string;
  reason?: string;
}): Buffer {
  const parts: Buffer[] = [encodeStringField(1, params.roomId)];
  if (params.initiator) {
    parts.push(encodeStringField(2, params.initiator));
  }
  parts.push(encodeStringField(3, params.target));
  if (params.reason) {
    parts.push(encodeStringField(4, params.reason));
  }
  return Buffer.concat(parts);
}

export interface SlashCommandInput {
  roomId: string;
  command: string;
  args: string;
  target?: string;
}

export function encodeSlashCommandProtobuf(input: SlashCommandInput): Buffer {
  const parts: Buffer[] = [
    encodeStringField(1, input.roomId),
    encodeStringField(2, input.command),
    encodeStringField(3, input.args),
  ];
  if (input.target) {
    parts.push(encodeStringField(4, input.target));
  }
  return Buffer.concat(parts);
}

export function encodeAppFrameProtobuf(payload: Record<string, unknown>): Buffer {
  return encodeBytesField(1, Buffer.from(JSON.stringify(payload), 'utf8'));
}

export function decodeAppEventJson(payload: Buffer): Record<string, unknown> | null {
  if (!payload || payload.length === 0) return null;
  const trimmed = payload.toString('utf8').trim();
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // fall through
    }
  }
  for (const entry of decodeProtobufEntries(payload)) {
    if (entry.wireType === 2 && entry.bytes) {
      const candidate = entry.bytes.toString('utf8').trim();
      if (candidate.startsWith('{') && candidate.endsWith('}')) {
        try {
          const parsed = JSON.parse(candidate) as unknown;
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            return parsed as Record<string, unknown>;
          }
        } catch {
          // continue
        }
      }
    }
  }
  return null;
}

export interface ParsedRoomStateMember {
  username: string;
  role: number;
  badge: string;
}

export function parseRoomStateMembers(bodyBytes: Buffer): ParsedRoomStateMember[] {
  const members: ParsedRoomStateMember[] = [];
  for (const entry of decodeProtobufEntries(bodyBytes)) {
    if (entry.fieldNumber === 5 && entry.wireType === 2 && entry.bytes) {
      const sub = parseProtobufMap(entry.bytes);
      const username =
        sub[1] instanceof Buffer ? sub[1].toString('utf8').replace(/\0/g, '').trim() : '';
      const role = typeof sub[2] === 'bigint' ? Number(sub[2]) : 1;
      const badge = sub[4] instanceof Buffer ? sub[4].toString('utf8').trim() : '';
      if (username) {
        members.push({ username, role, badge });
      }
    }
  }
  return members;
}

export function computeTransferSecurityToken(username: string, accessToken: string): string {
  return crypto
    .createHash('sha256')
    .update(Buffer.from(`${username}${accessToken}`, 'utf8'))
    .digest('hex');
}

export function redactLogPayload(payload: unknown): unknown {
  if (payload === null || payload === undefined) return payload;
  if (typeof payload !== 'object') return payload;
  if (Array.isArray(payload)) return payload.map(redactLogPayload);
  const rec = payload as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(rec)) {
    const lower = k.toLowerCase();
    if (
      lower === 'password' ||
      lower === 'pin' ||
      lower === 'newpin' ||
      lower === 'token' ||
      lower === 'refreshtoken' ||
      lower === 'refresh_token' ||
      lower === 'sessionkey' ||
      lower === 'metadata' ||
      lower === 'cookie' ||
      lower === 'set-cookie' ||
      lower === 'authorization' ||
      lower === 'x-csrf-token' ||
      lower === 'x-xsrf-token' ||
      lower === 'x-session-id' ||
      lower === 'x-auth-token' ||
      lower === 'x-token'
    ) {
      out[k] = '[REDACTED]';
    } else {
      out[k] = redactLogPayload(v);
    }
  }
  return out;
}
