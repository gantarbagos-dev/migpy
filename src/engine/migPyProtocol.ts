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

function varintByteLengthNumber(value: number): number {
  let v = value > 0 ? Math.floor(value) : 0;
  let len = 1;
  while (v >= 0x80) {
    v = Math.floor(v / 128);
    len += 1;
  }
  return len;
}

function varintByteLength(value: number | bigint): number {
  if (typeof value === 'number') {
    return value <= 0x1fffffff_ffff ? varintByteLengthNumber(value) : varintByteLength(BigInt(Math.max(0, Math.floor(value))));
  }
  let v = value > 0n ? value : 0n;
  let len = 1;
  while (v >= 0x80n) {
    v >>= 7n;
    len += 1;
  }
  return len;
}

function writeVarint(buf: Buffer, offset: number, value: number | bigint): number {
  if (typeof value === 'number' && value <= 0x1fffffff_ffff) {
    let v = value > 0 ? Math.floor(value) : 0;
    while (v >= 0x80) {
      buf[offset++] = (v & 0x7f) | 0x80;
      v = Math.floor(v / 128);
    }
    buf[offset++] = v & 0x7f;
    return offset;
  }
  let v = typeof value === 'bigint' ? value : BigInt(Math.max(0, Math.floor(value)));
  if (v < 0n) v = 0n;
  while (v >= 0x80n) {
    buf[offset++] = Number((v & 0x7fn) | 0x80n);
    v >>= 7n;
  }
  buf[offset++] = Number(v & 0x7fn);
  return offset;
}

function writeVarintField(buf: Buffer, offset: number, fieldNumber: number, value: number | bigint): number {
  offset = writeVarint(buf, offset, (fieldNumber << 3) | 0);
  return writeVarint(buf, offset, value);
}

function writeBytesFieldHeader(buf: Buffer, offset: number, fieldNumber: number, byteLen: number): number {
  offset = writeVarint(buf, offset, (fieldNumber << 3) | 2);
  return writeVarint(buf, offset, byteLen);
}

function writeStringField(
  buf: Buffer,
  offset: number,
  fieldNumber: number,
  value: string,
  byteLen: number
): number {
  offset = writeBytesFieldHeader(buf, offset, fieldNumber, byteLen);
  if (byteLen > 0) {
    buf.write(value, offset, byteLen, 'utf8');
    offset += byteLen;
  }
  return offset;
}

export function encodeVarint(value: number | bigint): Buffer {
  const buf = Buffer.allocUnsafe(varintByteLength(value));
  writeVarint(buf, 0, value);
  return buf;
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
  const buf = Buffer.allocUnsafe(varintByteLengthNumber(tag) + varintByteLength(value));
  const off = writeVarint(buf, 0, tag);
  writeVarint(buf, off, value);
  return buf;
}

export function encodeBytesField(fieldNumber: number, value: Buffer): Buffer {
  const tag = (fieldNumber << 3) | 2;
  const buf = Buffer.allocUnsafe(
    varintByteLengthNumber(tag) + varintByteLengthNumber(value.length) + value.length
  );
  let off = writeVarint(buf, 0, tag);
  off = writeVarint(buf, off, value.length);
  value.copy(buf, off);
  return buf;
}

export function encodeStringField(fieldNumber: number, value: string): Buffer {
  const byteLen = Buffer.byteLength(value, 'utf8');
  const tag = (fieldNumber << 3) | 2;
  const buf = Buffer.allocUnsafe(
    varintByteLengthNumber(tag) + varintByteLengthNumber(byteLen) + byteLen
  );
  writeStringField(buf, 0, fieldNumber, value, byteLen);
  return buf;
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
  sessionKeyObject?: crypto.KeyObject | null;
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
  const sig = crypto
    .createHmac('sha256', params.sessionKeyObject ?? params.sessionKey)
    .update(body)
    .digest()
    .subarray(0, 16);
  return Buffer.concat([body, encodeBytesField(7, sig)]);
}

const EMPTY_AUTH_TAG_FIELD = Buffer.from([0x42, 0x00]); // field 8, bytes, len 0
const AUTH_TAG_FIELD_HEADER = Buffer.from([0x42, 0x10]); // field 8, bytes, len 16
let hmacInputScratch = Buffer.allocUnsafe(512);

export function buildAuthenticatedEnvelopeV4(params: {
  sessionKey: Buffer;
  sessionKeyObject?: crypto.KeyObject | null;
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
  timestampSec?: number;
}): Buffer {
  const flags = params.reliable ? 1 : 0;
  const ack = params.ack ?? 0;
  const timestamp = params.timestampSec ?? Math.floor(Date.now() / 1000);
  const routingToken =
    params.routingToken && params.routingToken.length > 0
      ? params.routingToken
      : encodeRoutingToken({
          sessionId: params.sessionId,
          userId: params.userId,
          roomId: params.roomId,
          sessionKey: params.sessionKey,
          sessionKeyObject: params.sessionKeyObject,
        });
  const hasRouting = routingToken.length > 0;
  const routingTagLen = 1; // field 9, wire type 2 = 0x4A (1 byte)
  const bodyTag = (params.bodyFieldNumber << 3) | 2;
  const prefixLen =
    1 + varintByteLengthNumber(4) +
    1 + varintByteLengthNumber(params.opcode) +
    1 + varintByteLengthNumber(flags) +
    1 + varintByteLength(params.sessionId) +
    1 + varintByteLengthNumber(params.sequence) +
    1 + varintByteLengthNumber(ack) +
    1 + varintByteLengthNumber(timestamp);
  const authFieldLen = 18; // [0x42, 0x10] + 16-byte HMAC tag
  const routingFieldLen = hasRouting
    ? routingTagLen + varintByteLengthNumber(routingToken.length) + routingToken.length
    : 0;
  const bodyFieldLen =
    varintByteLengthNumber(bodyTag) + varintByteLengthNumber(params.bodyBytes.length) + params.bodyBytes.length;
  const totalLen = prefixLen + authFieldLen + routingFieldLen + bodyFieldLen;

  const out = Buffer.allocUnsafe(totalLen);
  let off = 0;
  off = writeVarintField(out, off, 1, 4);
  off = writeVarintField(out, off, 2, params.opcode);
  off = writeVarintField(out, off, 3, flags);
  off = writeVarintField(out, off, 4, params.sessionId);
  off = writeVarintField(out, off, 5, params.sequence);
  off = writeVarintField(out, off, 6, ack);
  off = writeVarintField(out, off, 7, timestamp);
  const prefixEnd = off;

  out[off++] = AUTH_TAG_FIELD_HEADER[0];
  out[off++] = AUTH_TAG_FIELD_HEADER[1];
  const tagOffset = off;
  off += 16;
  const suffixStart = off;

  if (hasRouting) {
    off = writeBytesFieldHeader(out, off, 9, routingToken.length);
    routingToken.copy(out, off);
    off += routingToken.length;
  }
  off = writeBytesFieldHeader(out, off, params.bodyFieldNumber, params.bodyBytes.length);
  params.bodyBytes.copy(out, off);

  const suffixLen = totalLen - suffixStart;
  const hmacInputLen = prefixEnd + 2 + suffixLen;
  if (hmacInputScratch.length < hmacInputLen) {
    hmacInputScratch = Buffer.allocUnsafe(Math.max(hmacInputLen, 512));
  }
  out.copy(hmacInputScratch, 0, 0, prefixEnd);
  hmacInputScratch[prefixEnd] = EMPTY_AUTH_TAG_FIELD[0];
  hmacInputScratch[prefixEnd + 1] = EMPTY_AUTH_TAG_FIELD[1];
  out.copy(hmacInputScratch, prefixEnd + 2, suffixStart, totalLen);

  const digest = crypto
    .createHmac('sha256', params.sessionKeyObject ?? params.sessionKey)
    .update(hmacInputScratch.subarray(0, hmacInputLen))
    .digest();
  digest.copy(out, tagOffset, 0, 16);
  return out;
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

const KICK_UTF8_CACHE_MAX = 512;
const kickUtf8Cache = new Map<string, Buffer>();

function getCachedKickUtf8(value: string): Buffer {
  let cached = kickUtf8Cache.get(value);
  if (cached) return cached;
  cached = Buffer.from(value, 'utf8');
  if (kickUtf8Cache.size >= KICK_UTF8_CACHE_MAX) {
    const oldestKey = kickUtf8Cache.keys().next().value;
    if (oldestKey !== undefined) {
      kickUtf8Cache.delete(oldestKey);
    }
  }
  kickUtf8Cache.set(value, cached);
  return cached;
}

function writeCachedBytesField(
  buf: Buffer,
  offset: number,
  fieldNumber: number,
  valueBytes: Buffer
): number {
  offset = writeBytesFieldHeader(buf, offset, fieldNumber, valueBytes.length);
  if (valueBytes.length > 0) {
    valueBytes.copy(buf, offset);
    offset += valueBytes.length;
  }
  return offset;
}

export function encodeKickCommandBody(params: {
  roomId: string;
  target: string;
  initiator?: string;
  reason?: string;
}): Buffer {
  const roomBytes = getCachedKickUtf8(params.roomId);
  const initBytes = params.initiator ? getCachedKickUtf8(params.initiator) : null;
  const targetBytes = getCachedKickUtf8(params.target);
  const reasonBytes = params.reason ? Buffer.from(params.reason, 'utf8') : null;

  let totalLen = 1 + varintByteLengthNumber(roomBytes.length) + roomBytes.length;
  if (initBytes) {
    totalLen += 1 + varintByteLengthNumber(initBytes.length) + initBytes.length;
  }
  totalLen += 1 + varintByteLengthNumber(targetBytes.length) + targetBytes.length;
  if (reasonBytes) {
    totalLen += 1 + varintByteLengthNumber(reasonBytes.length) + reasonBytes.length;
  }

  const out = Buffer.allocUnsafe(totalLen);
  let off = writeCachedBytesField(out, 0, 1, roomBytes);
  if (initBytes) {
    off = writeCachedBytesField(out, off, 2, initBytes);
  }
  off = writeCachedBytesField(out, off, 3, targetBytes);
  if (reasonBytes) {
    writeCachedBytesField(out, off, 4, reasonBytes);
  }
  return out;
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

export function decodeAppEventJson(payload: Buffer, depth = 0): Record<string, unknown> | null {
  if (!payload || payload.length === 0 || depth > 4) return null;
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
    if (entry.wireType === 2 && entry.bytes && entry.bytes.length > 0) {
      const candidate = entry.bytes.toString('utf8').trim();
      if (candidate.startsWith('{') && candidate.endsWith('}')) {
        try {
          const parsed = JSON.parse(candidate) as unknown;
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            return parsed as Record<string, unknown>;
          }
        } catch {
          // continue to nested check
        }
      }
      if (depth < 4 && entry.bytes.length >= 4) {
        const nested = decodeAppEventJson(entry.bytes, depth + 1);
        if (nested) return nested;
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
