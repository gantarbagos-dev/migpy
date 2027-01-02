package id.migsock.newapp

import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.nio.charset.StandardCharsets
import java.security.MessageDigest
import java.security.SecureRandom
import javax.crypto.Mac
import javax.crypto.spec.SecretKeySpec

/**
 * Native Kotlin port of src/engine/migPyProtocol.ts (MigPy v4 UDP Protocol).
 * Compatible with Android minSdk 24 and Java 17.
 */
object MigPyProtocol {
    const val OP_HELLO = 1
    const val OP_HELLO_PROOF = 2
    const val OP_PING = 3
    const val OP_JOIN = 5
    const val OP_LEAVE = 6
    const val OP_ROOM_MESSAGE = 7
    const val OP_APP_FRAME = 12
    const val OP_SLASH_COMMAND = 14
    const val OP_KICK = 15
    const val OP_HEARTBEAT = 16
    const val OP_CHALLENGE = 129
    const val OP_HELLO_OK = 130
    const val OP_PONG = 131
    const val OP_ERROR = 132
    const val OP_ROOM_EVENT = 133
    const val OP_ROOM_STATE = 137
    const val OP_APP_EVENT = 138
    const val OP_KICK_VOTE_STATUS = 139
    const val OP_KICK_RESULT = 140

    // APP_EVENT_PROTOBUF (1 << 8) | HEARTBEAT_PROTOBUF (1 << 9) = 768
    const val UDP_CAPABILITIES = (1 shl 8) or (1 shl 9)

    private val EMPTY_AUTH_TAG_FIELD = byteArrayOf(0x42.toByte(), 0x00.toByte())
    private val AUTH_TAG_FIELD_HEADER = byteArrayOf(0x42.toByte(), 0x10.toByte())
    private val secureRandom = SecureRandom()

    fun opcodeName(opcode: Int): String = when (opcode) {
        OP_HELLO -> "OP_HELLO"
        OP_HELLO_PROOF -> "OP_HELLO_PROOF"
        OP_PING -> "OP_PING"
        OP_JOIN -> "OP_JOIN"
        OP_LEAVE -> "OP_LEAVE"
        OP_ROOM_MESSAGE -> "OP_ROOM_MESSAGE"
        OP_APP_FRAME -> "OP_APP_FRAME"
        OP_SLASH_COMMAND -> "OP_SLASH_COMMAND"
        OP_KICK -> "OP_KICK"
        OP_HEARTBEAT -> "OP_HEARTBEAT"
        OP_CHALLENGE -> "OP_CHALLENGE"
        OP_HELLO_OK -> "OP_HELLO_OK"
        OP_PONG -> "OP_PONG"
        OP_ERROR -> "OP_ERROR"
        OP_ROOM_EVENT -> "OP_ROOM_EVENT"
        OP_ROOM_STATE -> "OP_ROOM_STATE"
        OP_APP_EVENT -> "OP_APP_EVENT"
        OP_KICK_VOTE_STATUS -> "OP_KICK_VOTE_STATUS"
        OP_KICK_RESULT -> "OP_KICK_RESULT"
        else -> formatOpcodeHex(opcode)
    }

    fun formatOpcodeHex(opcode: Int): String {
        val hex = Integer.toHexString(opcode and 0xFF).uppercase()
        return if (hex.length == 1) "0x0$hex" else "0x$hex"
    }

    fun randomBytes(count: Int): ByteArray {
        val out = ByteArray(count)
        secureRandom.nextBytes(out)
        return out
    }

    fun writeVarintUnsigned(out: ByteArrayOutputStream, value: Long) {
        var v = value
        while (true) {
            if ((v and 0x7FL.inv()) == 0L) {
                out.write(v.toInt())
                return
            }
            out.write(((v and 0x7FL) or 0x80L).toInt())
            v = v ushr 7
        }
    }

    fun encodeVarintField(out: ByteArrayOutputStream, fieldNumber: Int, value: Long) {
        writeVarintUnsigned(out, ((fieldNumber shl 3) or 0).toLong() and 0xFFFFFFFFL)
        writeVarintUnsigned(out, value)
    }

    fun encodeBytesField(out: ByteArrayOutputStream, fieldNumber: Int, value: ByteArray) {
        writeVarintUnsigned(out, ((fieldNumber shl 3) or 2).toLong() and 0xFFFFFFFFL)
        writeVarintUnsigned(out, value.size.toLong())
        if (value.isNotEmpty()) {
            out.write(value)
        }
    }

    fun encodeStringField(out: ByteArrayOutputStream, fieldNumber: Int, value: String) {
        encodeBytesField(out, fieldNumber, value.toByteArray(StandardCharsets.UTF_8))
    }

    data class ProtoEntry(
        val fieldNumber: Int,
        val wireType: Int,
        val varint: Long? = null,
        val bytes: ByteArray? = null
    )

    private fun decodeVarint(buf: ByteArray, startOffset: Int): Pair<Long, Int>? {
        var result = 0L
        var shift = 0
        var pos = startOffset
        while (pos < buf.size) {
            val b = buf[pos++].toInt() and 0xFF
            result = result or ((b and 0x7F).toLong() shl shift)
            if ((b and 0x80) == 0) {
                return Pair(result, pos)
            }
            shift += 7
            if (shift > 63) return null
        }
        return null
    }

    fun decodeProtobufEntries(buf: ByteArray): List<ProtoEntry> {
        val entries = mutableListOf<ProtoEntry>()
        var pos = 0
        while (pos < buf.size) {
            val tagRes = decodeVarint(buf, pos) ?: break
            pos = tagRes.second
            val tag = tagRes.first
            val fieldNumber = (tag ushr 3).toInt()
            val wireType = (tag and 0x07L).toInt()
            if (fieldNumber <= 0) break

            when (wireType) {
                0 -> {
                    val valRes = decodeVarint(buf, pos) ?: break
                    pos = valRes.second
                    entries.add(ProtoEntry(fieldNumber, wireType, varint = valRes.first))
                }
                2 -> {
                    val lenRes = decodeVarint(buf, pos) ?: break
                    pos = lenRes.second
                    val len = lenRes.first.toInt()
                    if (len < 0 || pos + len > buf.size) break
                    val slice = buf.copyOfRange(pos, pos + len)
                    pos += len
                    entries.add(ProtoEntry(fieldNumber, wireType, bytes = slice))
                }
                1 -> {
                    if (pos + 8 > buf.size) break
                    val slice = buf.copyOfRange(pos, pos + 8)
                    pos += 8
                    entries.add(ProtoEntry(fieldNumber, wireType, bytes = slice))
                }
                5 -> {
                    if (pos + 4 > buf.size) break
                    val slice = buf.copyOfRange(pos, pos + 4)
                    pos += 4
                    entries.add(ProtoEntry(fieldNumber, wireType, bytes = slice))
                }
                else -> break
            }
        }
        return entries
    }

    fun parseProtobufMap(buf: ByteArray): Map<Int, ProtoEntry> {
        val map = LinkedHashMap<Int, ProtoEntry>()
        for (entry in decodeProtobufEntries(buf)) {
            map[entry.fieldNumber] = entry
        }
        return map
    }

    private val hmacThreadLocal = object : ThreadLocal<Mac>() {
        override fun initialValue(): Mac = Mac.getInstance("HmacSHA256")
    }

    private val hmacScratchThreadLocal = object : ThreadLocal<ByteArray>() {
        override fun initialValue(): ByteArray = ByteArray(512)
    }

    private fun varintByteLength(value: Long): Int {
        var v = value
        var len = 1
        while ((v and 0x7FL.inv()) != 0L) {
            len++
            v = v ushr 7
        }
        return len
    }

    private fun writeVarintToArray(buf: ByteArray, start: Int, value: Long): Int {
        var off = start
        var v = value
        while (true) {
            if ((v and 0x7FL.inv()) == 0L) {
                buf[off++] = v.toByte()
                return off
            }
            buf[off++] = ((v and 0x7FL) or 0x80L).toByte()
            v = v ushr 7
        }
    }

    private fun writeVarintFieldToArray(buf: ByteArray, start: Int, fieldNumber: Int, value: Long): Int {
        val off = writeVarintToArray(buf, start, ((fieldNumber shl 3) or 0).toLong() and 0xFFFFFFFFL)
        return writeVarintToArray(buf, off, value)
    }

    private fun writeBytesFieldHeaderToArray(buf: ByteArray, start: Int, fieldNumber: Int, byteLen: Int): Int {
        val off = writeVarintToArray(buf, start, ((fieldNumber shl 3) or 2).toLong() and 0xFFFFFFFFL)
        return writeVarintToArray(buf, off, byteLen.toLong())
    }

    fun hmacSha256(key: ByteArray, vararg chunks: ByteArray): ByteArray {
        return hmacSha256(SecretKeySpec(key, "HmacSHA256"), *chunks)
    }

    fun hmacSha256(keySpec: SecretKeySpec, vararg chunks: ByteArray): ByteArray {
        val mac = hmacThreadLocal.get() ?: Mac.getInstance("HmacSHA256")
        mac.init(keySpec)
        for (chunk in chunks) {
            if (chunk.isNotEmpty()) {
                mac.update(chunk)
            }
        }
        return mac.doFinal()
    }

    private fun hmacSha256Range(keySpec: SecretKeySpec, buf: ByteArray, offset: Int, length: Int): ByteArray {
        val mac = hmacThreadLocal.get() ?: Mac.getInstance("HmacSHA256")
        mac.init(keySpec)
        mac.update(buf, offset, length)
        return mac.doFinal()
    }

    fun sha256Hex(input: String): String {
        val digest = MessageDigest.getInstance("SHA-256")
            .digest(input.toByteArray(StandardCharsets.UTF_8))
        val sb = StringBuilder(digest.size * 2)
        for (b in digest) {
            val v = b.toInt() and 0xFF
            sb.append(HEX_CHARS[v ushr 4])
            sb.append(HEX_CHARS[v and 0x0F])
        }
        return sb.toString()
    }

    private val HEX_CHARS = "0123456789abcdef".toCharArray()

    fun computeTransferSecurityToken(username: String, accessToken: String): String {
        return sha256Hex(username + accessToken)
    }

    fun encodeEnvelopeV4(
        version: Int = 4,
        opcode: Int,
        flags: Int,
        sessionId: Long,
        sequence: Long,
        ack: Long = 0L,
        timestamp: Long = System.currentTimeMillis() / 1000L,
        authTag: ByteArray = ByteArray(0),
        bodyFieldNumber: Int,
        bodyBytes: ByteArray,
        routingToken: ByteArray = ByteArray(0)
    ): ByteArray {
        val out = ByteArrayOutputStream(bodyBytes.size + 64)
        encodeVarintField(out, 1, version.toLong())
        encodeVarintField(out, 2, opcode.toLong())
        encodeVarintField(out, 3, flags.toLong())
        encodeVarintField(out, 4, sessionId)
        encodeVarintField(out, 5, sequence)
        encodeVarintField(out, 6, ack)
        encodeVarintField(out, 7, timestamp)
        encodeBytesField(out, 8, authTag)
        if (routingToken.isNotEmpty()) {
            encodeBytesField(out, 9, routingToken)
        }
        encodeBytesField(out, bodyFieldNumber, bodyBytes)
        return out.toByteArray()
    }

    fun encodeRoutingToken(
        sessionId: Long,
        userId: String,
        roomId: String,
        sessionKey: ByteArray?,
        sessionKeySpec: SecretKeySpec? = null
    ): ByteArray {
        if (sessionId == 0L || userId.isEmpty() || sessionKey == null || sessionKey.isEmpty()) {
            return ByteArray(0)
        }
        val nowMs = System.currentTimeMillis()
        val expiresMs = nowMs + 300_000L

        val bodyOut = ByteArrayOutputStream(96)
        encodeVarintField(bodyOut, 1, 1L)
        encodeVarintField(bodyOut, 2, sessionId)
        encodeStringField(bodyOut, 3, userId)
        if (roomId.isNotEmpty()) {
            encodeStringField(bodyOut, 4, roomId)
        }
        encodeVarintField(bodyOut, 5, nowMs)
        encodeVarintField(bodyOut, 6, expiresMs)
        val body = bodyOut.toByteArray()

        val keySpec = sessionKeySpec ?: SecretKeySpec(sessionKey, "HmacSHA256")
        val sigFull = hmacSha256(keySpec, body)
        val sig = sigFull.copyOfRange(0, 16)

        val finalOut = ByteArrayOutputStream(body.size + 20)
        finalOut.write(body)
        encodeBytesField(finalOut, 7, sig)
        return finalOut.toByteArray()
    }

    fun buildAuthenticatedEnvelopeV4(
        sessionKey: ByteArray,
        opcode: Int,
        reliable: Boolean,
        sessionId: Long,
        sequence: Long,
        ack: Long = 0L,
        userId: String,
        roomId: String,
        bodyFieldNumber: Int,
        bodyBytes: ByteArray,
        routingToken: ByteArray? = null,
        sessionKeySpec: SecretKeySpec? = null
    ): ByteArray {
        val flags = if (reliable) 1L else 0L
        val timestamp = System.currentTimeMillis() / 1000L
        val keySpec = sessionKeySpec ?: SecretKeySpec(sessionKey, "HmacSHA256")
        val rt = if (routingToken != null && routingToken.isNotEmpty()) {
            routingToken
        } else {
            encodeRoutingToken(sessionId, userId, roomId, sessionKey, keySpec)
        }

        val prefixLen =
            1 + varintByteLength(4L) +
            1 + varintByteLength(opcode.toLong()) +
            1 + varintByteLength(flags) +
            1 + varintByteLength(sessionId) +
            1 + varintByteLength(sequence) +
            1 + varintByteLength(ack) +
            1 + varintByteLength(timestamp)
        val hasRt = rt.isNotEmpty()
        val rtFieldLen = if (hasRt) 1 + varintByteLength(rt.size.toLong()) + rt.size else 0
        val bodyTagVal = ((bodyFieldNumber shl 3) or 2).toLong() and 0xFFFFFFFFL
        val bodyFieldLen = varintByteLength(bodyTagVal) + varintByteLength(bodyBytes.size.toLong()) + bodyBytes.size
        val totalLen = prefixLen + 18 + rtFieldLen + bodyFieldLen

        val out = ByteArray(totalLen)
        var off = 0
        off = writeVarintFieldToArray(out, off, 1, 4L)
        off = writeVarintFieldToArray(out, off, 2, opcode.toLong())
        off = writeVarintFieldToArray(out, off, 3, flags)
        off = writeVarintFieldToArray(out, off, 4, sessionId)
        off = writeVarintFieldToArray(out, off, 5, sequence)
        off = writeVarintFieldToArray(out, off, 6, ack)
        off = writeVarintFieldToArray(out, off, 7, timestamp)
        val prefixEnd = off

        out[off++] = AUTH_TAG_FIELD_HEADER[0]
        out[off++] = AUTH_TAG_FIELD_HEADER[1]
        val tagOffset = off
        off += 16
        val suffixStart = off

        if (hasRt) {
            off = writeBytesFieldHeaderToArray(out, off, 9, rt.size)
            System.arraycopy(rt, 0, out, off, rt.size)
            off += rt.size
        }
        off = writeBytesFieldHeaderToArray(out, off, bodyFieldNumber, bodyBytes.size)
        if (bodyBytes.isNotEmpty()) {
            System.arraycopy(bodyBytes, 0, out, off, bodyBytes.size)
        }

        val suffixLen = totalLen - suffixStart
        val hmacInputLen = prefixEnd + 2 + suffixLen
        var scratch = hmacScratchThreadLocal.get()
        if (scratch == null || scratch.size < hmacInputLen) {
            scratch = ByteArray(maxOf(hmacInputLen, 512))
            hmacScratchThreadLocal.set(scratch)
        }
        System.arraycopy(out, 0, scratch, 0, prefixEnd)
        scratch[prefixEnd] = EMPTY_AUTH_TAG_FIELD[0]
        scratch[prefixEnd + 1] = EMPTY_AUTH_TAG_FIELD[1]
        System.arraycopy(out, suffixStart, scratch, prefixEnd + 2, suffixLen)

        val digest = hmacSha256Range(keySpec, scratch, 0, hmacInputLen)
        System.arraycopy(digest, 0, out, tagOffset, 16)
        return out
    }

    fun encodeHelloBody(token: String, nonce: ByteArray, capabilities: Int = UDP_CAPABILITIES): ByteArray {
        val out = ByteArrayOutputStream(token.length + nonce.size + 16)
        encodeBytesField(out, 1, token.toByteArray(StandardCharsets.UTF_8))
        encodeBytesField(out, 2, nonce)
        encodeVarintField(out, 3, capabilities.toLong())
        return out.toByteArray()
    }

    fun encodeHelloProofBody(
        cookie: ByteArray,
        nonce: ByteArray,
        token: String,
        capabilities: Int = UDP_CAPABILITIES
    ): ByteArray {
        val out = ByteArrayOutputStream(cookie.size + nonce.size + token.length + 20)
        encodeBytesField(out, 1, cookie)
        encodeBytesField(out, 2, nonce)
        encodeBytesField(out, 3, token.toByteArray(StandardCharsets.UTF_8))
        encodeVarintField(out, 4, capabilities.toLong())
        return out.toByteArray()
    }

    fun encodePingBody(nonce: ByteArray): ByteArray {
        val out = ByteArrayOutputStream(nonce.size + 4)
        encodeBytesField(out, 1, nonce)
        return out.toByteArray()
    }

    fun encodeRoomRefBody(roomId: String): ByteArray {
        val out = ByteArrayOutputStream(roomId.length + 8)
        encodeStringField(out, 1, roomId)
        return out.toByteArray()
    }

    fun encodeWireMessageBody(text: String): ByteArray {
        val msgId = randomBytes(16)
        val clientMsgId = randomBytes(16)
        val contentBytes = text.toByteArray(StandardCharsets.UTF_8)
        val out = ByteArrayOutputStream(contentBytes.size + 48)
        encodeBytesField(out, 1, msgId)
        encodeBytesField(out, 2, clientMsgId)
        encodeVarintField(out, 3, 1L) // Text
        encodeVarintField(out, 4, 0L) // flags
        encodeBytesField(out, 5, contentBytes)
        return out.toByteArray()
    }

    fun encodeRoomMessageBody(roomId: String, text: String): ByteArray {
        val wire = encodeWireMessageBody(text)
        val out = ByteArrayOutputStream(roomId.length + wire.size + 12)
        encodeStringField(out, 1, roomId)
        encodeBytesField(out, 2, wire)
        return out.toByteArray()
    }

    fun encodeKickCommandBody(
        roomId: String,
        target: String,
        initiator: String? = null,
        reason: String? = null
    ): ByteArray {
        val out = ByteArrayOutputStream(roomId.length + target.length + 48)
        encodeStringField(out, 1, roomId)
        if (!initiator.isNullOrEmpty()) {
            encodeStringField(out, 2, initiator)
        }
        encodeStringField(out, 3, target)
        if (!reason.isNullOrEmpty()) {
            encodeStringField(out, 4, reason)
        }
        return out.toByteArray()
    }

    fun encodeSlashCommandProtobuf(
        roomId: String,
        command: String,
        args: String,
        target: String? = null
    ): ByteArray {
        val out = ByteArrayOutputStream(roomId.length + command.length + args.length + 32)
        encodeStringField(out, 1, roomId)
        encodeStringField(out, 2, command)
        encodeStringField(out, 3, args)
        if (!target.isNullOrEmpty()) {
            encodeStringField(out, 4, target)
        }
        return out.toByteArray()
    }

    fun encodeAppFrameProtobuf(payload: JSONObject): ByteArray {
        val out = ByteArrayOutputStream(128)
        encodeBytesField(out, 1, payload.toString().toByteArray(StandardCharsets.UTF_8))
        return out.toByteArray()
    }

    fun decodeAppEventJson(payload: ByteArray, depth: Int = 0): JSONObject? {
        if (payload.isEmpty() || depth > 4) return null
        try {
            val trimmed = String(payload, StandardCharsets.UTF_8).trim()
            if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
                return JSONObject(trimmed)
            }
        } catch (_: Throwable) {
        }
        for (entry in decodeProtobufEntries(payload)) {
            if (entry.wireType == 2 && entry.bytes != null && entry.bytes.isNotEmpty()) {
                try {
                    val candidate = String(entry.bytes, StandardCharsets.UTF_8).trim()
                    if (candidate.startsWith("{") && candidate.endsWith("}")) {
                        return JSONObject(candidate)
                    }
                } catch (_: Throwable) {
                }
                if (depth < 4 && entry.bytes.size >= 4) {
                    val nested = decodeAppEventJson(entry.bytes, depth + 1)
                    if (nested != null) return nested
                }
            }
        }
        return null
    }

    data class ParsedRoomMember(val username: String, val role: Int, val badge: String)

    fun parseRoomStateMembers(bodyBytes: ByteArray): List<ParsedRoomMember> {
        val members = mutableListOf<ParsedRoomMember>()
        for (entry in decodeProtobufEntries(bodyBytes)) {
            if (entry.fieldNumber == 5 && entry.wireType == 2 && entry.bytes != null) {
                val sub = parseProtobufMap(entry.bytes)
                val usernameBytes = sub[1]?.bytes
                val username = if (usernameBytes != null) {
                    String(usernameBytes, StandardCharsets.UTF_8).replace("\u0000", "").trim()
                } else {
                    ""
                }
                val role = sub[2]?.varint?.toInt() ?: 1
                val badgeBytes = sub[4]?.bytes
                val badge = if (badgeBytes != null) {
                    String(badgeBytes, StandardCharsets.UTF_8).trim()
                } else {
                    ""
                }
                if (username.isNotEmpty()) {
                    members.add(ParsedRoomMember(username, role, badge))
                }
            }
        }
        return members
    }

    fun extractPrintableStrings(buf: ByteArray, depth: Int = 0): List<String> {
        if (buf.isEmpty() || depth > 3) return emptyList()
        val out = mutableListOf<String>()
        for (entry in decodeProtobufEntries(buf)) {
            if (entry.wireType == 2 && entry.bytes != null && entry.bytes.isNotEmpty()) {
                val s = String(entry.bytes, StandardCharsets.UTF_8).replace("\u0000", "").trim()
                if (s.length in 1..400 && isMostlyPrintable(s)) {
                    out.add(s)
                } else if (depth < 3 && entry.bytes.size >= 2) {
                    out.addAll(extractPrintableStrings(entry.bytes, depth + 1))
                }
            }
        }
        return out
    }

    private fun isMostlyPrintable(s: String): Boolean {
        var printable = 0
        for (ch in s) {
            val code = ch.code
            if (code in 32..126 || code in 160..65533 || ch == '\n' || ch == '\r' || ch == '\t') {
                printable++
            }
        }
        return s.isNotEmpty() && printable * 100 / s.length >= 85
    }
}
