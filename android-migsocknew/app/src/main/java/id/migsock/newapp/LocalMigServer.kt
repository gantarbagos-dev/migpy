package id.migsock.newapp

import android.content.Context
import android.content.res.AssetManager
import android.util.Base64
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import org.json.JSONArray
import org.json.JSONObject
import java.io.BufferedInputStream
import java.io.ByteArrayOutputStream
import java.io.DataInputStream
import java.io.EOFException
import java.io.IOException
import java.io.InputStream
import java.io.OutputStream
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.nio.charset.StandardCharsets
import java.security.MessageDigest
import java.security.SecureRandom
import java.util.Locale
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.ConcurrentLinkedQueue
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Embedded standalone HTTP + WebSocket server inside the Android APK.
 * Serves static web assets from assets/www/ AND implements the full /api/... + /api/ws
 * backend natively via LocalMigEngine (no Termux / no VPS required for LOCALHOST mode).
 */
class LocalMigServer private constructor(private val assets: AssetManager) {

    private var serverSocket: ServerSocket? = null
    private val running = AtomicBoolean(false)
    private val acceptExecutor = Executors.newSingleThreadExecutor()
    private val clientExecutor = Executors.newCachedThreadPool()
    private val secureRandom = SecureRandom()

    private class ClientSession(
        val id: String,
        val clientId: String,
        val engine: LocalMigEngine
    ) {
        @Volatile var activeWsSend: ((String) -> Unit)? = null
        @Volatile var activeWsClose: (() -> Unit)? = null
        @Volatile var unsubscribe: (() -> Unit)? = null
        @Volatile var unlockedGuardFlood: Boolean = false
        @Volatile var lastActivityAt: Long = System.currentTimeMillis()
        val destroyed = AtomicBoolean(false)
    }

    private val sessions = ConcurrentHashMap<String, ClientSession>()

    private val noDelaySocketFactory = object : javax.net.SocketFactory() {
        private val delegate = javax.net.SocketFactory.getDefault()
        private fun tune(socket: Socket): Socket {
            try { socket.tcpNoDelay = true } catch (_: Throwable) {}
            return socket
        }
        override fun createSocket(): Socket = tune(delegate.createSocket())
        override fun createSocket(host: String?, port: Int): Socket = tune(delegate.createSocket(host, port))
        override fun createSocket(host: String?, port: Int, localHost: InetAddress?, localPort: Int): Socket =
            tune(delegate.createSocket(host, port, localHost, localPort))
        override fun createSocket(host: InetAddress?, port: Int): Socket = tune(delegate.createSocket(host, port))
        override fun createSocket(address: InetAddress?, port: Int, localAddress: InetAddress?, localPort: Int): Socket =
            tune(delegate.createSocket(address, port, localAddress, localPort))
    }

    private val okHttpClient = OkHttpClient.Builder()
        .socketFactory(noDelaySocketFactory)
        .pingInterval(20, TimeUnit.SECONDS)
        .readTimeout(0, TimeUnit.MILLISECONDS)
        .build()

    @Volatile
    var port: Int = 0
        private set

    fun start() {
        if (running.get()) return
        val loopback = InetAddress.getByName("127.0.0.1")
        val bound = ServerSocket(0, 64, loopback)
        serverSocket = bound
        port = bound.localPort
        running.set(true)

        acceptExecutor.execute {
            while (running.get()) {
                try {
                    val client = bound.accept()
                    client.tcpNoDelay = true
                    clientExecutor.execute { handleClient(client) }
                } catch (_: Throwable) {
                    if (!running.get()) break
                }
            }
        }
    }

    fun stop() {
        running.set(false)
        for (id in sessions.keys.toList()) {
            destroySession(id)
        }
        try { serverSocket?.close() } catch (_: Throwable) {}
        serverSocket = null
    }

    private fun randomHex64(): String {
        val bytes = ByteArray(32)
        secureRandom.nextBytes(bytes)
        val hex = "0123456789abcdef".toCharArray()
        val sb = StringBuilder(64)
        for (b in bytes) {
            val v = b.toInt() and 0xFF
            sb.append(hex[v ushr 4])
            sb.append(hex[v and 0x0F])
        }
        return sb.toString()
    }

    private fun safeEqual(a: String, b: String): Boolean {
        if (a.length != b.length) return false
        var diff = 0
        for (i in a.indices) diff = diff or (a[i].code xor b[i].code)
        return diff == 0
    }

    private fun createSession(clientId: String): ClientSession {
        val id = randomHex64()
        val engine = LocalMigEngine()
        val session = ClientSession(id, clientId, engine)
        session.unsubscribe = engine.subscribe { snapshot ->
            val sendFn = session.activeWsSend
            if (!session.destroyed.get() && sendFn != null) {
                try {
                    val msg = JSONObject().put("type", "snapshot").put("data", snapshot).toString()
                    sendFn(msg)
                } catch (_: Throwable) {
                }
            }
        }
        sessions[id] = session
        return session
    }

    private fun destroySession(sessionId: String) {
        val session = sessions.remove(sessionId) ?: return
        if (!session.destroyed.compareAndSet(false, true)) return
        session.unsubscribe?.invoke()
        session.unsubscribe = null
        session.activeWsSend = null
        try { session.activeWsClose?.invoke() } catch (_: Throwable) {}
        session.activeWsClose = null
        session.engine.destroy()
    }

    private fun extractBearerToken(headers: Map<String, String>): String? {
        val auth = headers["authorization"] ?: return null
        if (!auth.startsWith("Bearer ")) return null
        val tok = auth.substring(7).trim()
        return if (SESSION_TOKEN_RE.matches(tok)) tok else null
    }

    private fun extractClientId(headers: Map<String, String>, body: JSONObject?): String? {
        val raw = headers["x-client-id"]?.trim().takeIf { !it.isNullOrEmpty() }
            ?: body?.optString("clientId", "")?.trim().orEmpty()
        return if (CLIENT_ID_RE.matches(raw)) raw else null
    }

    private fun handleClient(socket: Socket) {
        try {
            val input = BufferedInputStream(socket.getInputStream(), 16384)
            val output = socket.getOutputStream()

            val headerText = readHttpHeaders(input) ?: run {
                socket.close()
                return
            }

            val lines = headerText.split("\r\n")
            if (lines.isEmpty()) {
                socket.close()
                return
            }
            val requestParts = lines[0].split(" ")
            if (requestParts.size < 2) {
                socket.close()
                return
            }
            val method = requestParts[0].uppercase(Locale.US)
            val rawTarget = requestParts[1]
            val pathOnly = rawTarget.substringBefore('?')
            val queryStr = if (rawTarget.contains('?')) rawTarget.substringAfter('?') else ""

            val headers = HashMap<String, String>()
            for (i in 1 until lines.size) {
                val idx = lines[i].indexOf(':')
                if (idx > 0) {
                    val k = lines[i].substring(0, idx).trim().lowercase(Locale.US)
                    val v = lines[i].substring(idx + 1).trim()
                    headers[k] = v
                }
            }

            val upgrade = headers["upgrade"]?.lowercase(Locale.US)
            if (method == "GET" && upgrade == "websocket") {
                val wsKey = headers["sec-websocket-key"]
                if (wsKey.isNullOrBlank()) {
                    writeJson(output, 400, headers, JSONObject().put("ok", false).put("error", "Missing Sec-WebSocket-Key"))
                    socket.close()
                    return
                }
                if (pathOnly == "/api/ws") {
                    handleLocalApiWebSocket(socket, input, output, wsKey)
                    return
                }
                if (pathOnly == "/mig33-relay") {
                    handleWebSocketRelay(socket, input, output, wsKey)
                    return
                }
            }

            // CORS preflight for /api/*
            if (method == "OPTIONS" && (pathOnly == "/api" || pathOnly.startsWith("/api/"))) {
                writeCorsPreflight(output, headers)
                socket.close()
                return
            }

            if (pathOnly == "/api/apk-admin-token") {
                handleApkAdminToken(method, input, output, headers)
                socket.close()
                return
            }

            if (pathOnly == "/api" || pathOnly.startsWith("/api/")) {
                handleNativeApi(method, pathOnly, queryStr, headers, input, output)
                socket.close()
                return
            }

            if (method != "GET" && method != "HEAD") {
                writeJson(output, 405, headers, JSONObject().put("ok", false).put("error", "Method Not Allowed"))
                socket.close()
                return
            }

            serveAsset(output, pathOnly, method == "HEAD")
            socket.close()
        } catch (_: Throwable) {
            try { socket.close() } catch (_: Throwable) {}
        }
    }

    private fun readRequestBodyBytes(input: InputStream, headers: Map<String, String>): ByteArray {
        val len = headers["content-length"]?.toIntOrNull() ?: 0
        if (len <= 0) return ByteArray(0)
        if (len > 4 * 1024 * 1024) throw IllegalArgumentException("Payload terlalu besar.")
        val buf = ByteArray(len)
        val dataIn = DataInputStream(input)
        dataIn.readFully(buf)
        return buf
    }

    private fun parseJsonBody(input: InputStream, headers: Map<String, String>): JSONObject {
        val bytes = readRequestBodyBytes(input, headers)
        if (bytes.isEmpty()) return JSONObject()
        val text = String(bytes, StandardCharsets.UTF_8).trim()
        if (text.isEmpty()) return JSONObject()
        return try { JSONObject(text) } catch (_: Throwable) { JSONObject() }
    }

    private fun handleApkAdminToken(
        method: String,
        input: InputStream,
        output: OutputStream,
        headers: Map<String, String>
    ) {
        if (method == "POST") {
            val bodyJson = parseJsonBody(input, headers)
            val idToken = bodyJson.optString("idToken", "").trim()
            val accessToken = bodyJson.optString("accessToken", "").trim()
            if (idToken.isBlank() && accessToken.isBlank()) {
                writeJson(output, 400, headers, JSONObject().put("ok", false).put("error", "Missing token"))
                return
            }
            setPendingAdminToken(idToken, accessToken)
            writeJson(output, 200, headers, JSONObject().put("ok", true))
            return
        }
        if (method == "GET") {
            val pair = consumePendingAdminToken()
            val resp = JSONObject().apply {
                put("ok", true)
                put("hasToken", pair != null)
                put("idToken", pair?.first ?: "")
                put("accessToken", pair?.second ?: "")
            }
            writeJson(output, 200, headers, resp)
            return
        }
        writeJson(output, 405, headers, JSONObject().put("ok", false).put("error", "Method Not Allowed"))
    }

    private fun handleNativeApi(
        method: String,
        path: String,
        queryStr: String,
        headers: Map<String, String>,
        input: InputStream,
        output: OutputStream
    ) {
        // 1. Public health check
        if (method == "GET" && path == "/api/health") {
            val health = JSONObject().apply {
                put("ok", true)
                put("mode", "apk-native")
                put("restBaseUrl", "https://api.migpy.com")
                put("udpHost", "gateway.migpy.com")
                put("udpPort", 9191)
            }
            writeJson(output, 200, headers, health)
            return
        }

        val body = if (method == "POST" || method == "PUT") {
            try {
                parseJsonBody(input, headers)
            } catch (err: Throwable) {
                writeJson(output, 400, headers, JSONObject().put("ok", false).put("error", "Payload JSON tidak valid."))
                return
            }
        } else {
            JSONObject()
        }

        // 2. Public session creation
        if (method == "POST" && path == "/api/session") {
            val clientId = extractClientId(headers, body)
            if (clientId == null) {
                writeJson(output, 400, headers, JSONObject().put("ok", false).put("error", "Identitas isolasi klien tidak valid."))
                return
            }
            val existingTok = extractBearerToken(headers)
            val existing = if (existingTok != null) sessions[existingTok] else null
            if (existing != null && !existing.destroyed.get() && safeEqual(existing.clientId, clientId)) {
                existing.lastActivityAt = System.currentTimeMillis()
                writeJson(output, 200, headers, JSONObject().apply {
                    put("ok", true)
                    put("sessionToken", existing.id)
                    put("featureUnlocked", existing.unlockedGuardFlood)
                    put("snapshot", existing.engine.getSnapshot())
                })
                return
            }
            val session = createSession(clientId)
            writeJson(output, 200, headers, JSONObject().apply {
                put("ok", true)
                put("sessionToken", session.id)
                put("featureUnlocked", session.unlockedGuardFlood)
                put("snapshot", session.engine.getSnapshot())
            })
            return
        }

        // 3. Require valid session for all other /api/* endpoints
        val token = extractBearerToken(headers)
        val clientId = extractClientId(headers, body)
        val session = if (token != null) sessions[token] else null
        if (session == null || session.destroyed.get() || clientId == null || !safeEqual(session.clientId, clientId)) {
            writeJson(output, 401, headers, JSONObject().apply {
                put("ok", false)
                put("code", "SESSION_EXPIRED")
                put("error", "Sesi isolasi tidak valid atau telah berakhir.")
            })
            return
        }
        session.lastActivityAt = System.currentTimeMillis()
        val engine = session.engine

        // Lock status routes (GUARD stays PIN-locked; FLOOD is always unlocked in local APK mode)
        if (method == "GET" && path == "/api/lock/status") {
            writeJson(output, 200, headers, JSONObject().put("ok", true).put("unlocked", session.unlockedGuardFlood))
            return
        }
        if (method == "POST" && path == "/api/lock/unlock") {
            val pin = body.optString("pin", "").trim()
            if (pin.isEmpty() || !safeEqual(pin, FEATURE_LOCK_PIN)) {
                writeJson(output, 403, headers, JSONObject().apply {
                    put("ok", false)
                    put("code", "INVALID_PIN")
                    put("error", "PIN salah. Tab GUARD tetap terkunci.")
                })
                return
            }
            session.unlockedGuardFlood = true
            writeJson(output, 200, headers, JSONObject().put("ok", true).put("unlocked", true))
            return
        }
        if (method == "POST" && path == "/api/lock/lock") {
            session.unlockedGuardFlood = false
            writeJson(output, 200, headers, JSONObject().put("ok", true).put("unlocked", false))
            return
        }

        // GUARD requires PIN unlock
        if (path.startsWith("/api/guard") && !session.unlockedGuardFlood) {
            writeJson(output, 403, headers, JSONObject().apply {
                put("ok", false)
                put("code", "PIN_REQUIRED")
                put("error", "Masukkan PIN terlebih dahulu untuk membuka tab GUARD.")
            })
            return
        }

        try {
            when {
                method == "POST" && path == "/api/session/close" -> {
                    destroySession(session.id)
                    writeJson(output, 200, headers, JSONObject().put("ok", true))
                }

                method == "GET" && path == "/api/state" -> {
                    val full = queryStr.contains("full=1")
                    writeJson(output, 200, headers, JSONObject().put("ok", true).put("snapshot", engine.getSnapshot(full, full)))
                }

                method == "POST" && path == "/api/config" -> {
                    val cfg = engine.updateConfig(body)
                    writeJson(output, 200, headers, JSONObject().put("ok", true).put("config", cfg).put("snapshot", engine.getSnapshot()))
                }

                method == "POST" && path == "/api/accounts/login" -> {
                    val slotIndex = if (body.has("slotIndex") && !body.isNull("slotIndex")) body.optInt("slotIndex") else null
                    val connectUdp = if (body.has("connectUdp")) body.optBoolean("connectUdp", true) else true
                    val account = engine.loginAccount(
                        username = body.optString("username", ""),
                        password = body.optString("password", ""),
                        invisible = body.optBoolean("invisible", false),
                        slotIndex = slotIndex,
                        connectUdp = connectUdp
                    )
                    writeJson(output, 200, headers, JSONObject().put("ok", true).put("account", account).put("snapshot", engine.getSnapshot()))
                }

                method == "POST" && path == "/api/accounts/login-batch" -> {
                    val slots = body.optJSONArray("slots") ?: JSONArray()
                    // FLOOD / extra slots are always enabled in standalone localhost mode
                    val maxSlots: Int? = null
                    val res = engine.loginSlotsBatch(slots, maxSlots)
                    res.put("ok", true)
                    res.put("snapshot", engine.getSnapshot())
                    writeJson(output, 200, headers, res)
                }

                method == "POST" && path.startsWith("/api/accounts/") && path.endsWith("/refresh") -> {
                    val id = java.net.URLDecoder.decode(path.removePrefix("/api/accounts/").removeSuffix("/refresh"), "UTF-8")
                    engine.refreshAccountToken(id)
                    writeJson(output, 200, headers, JSONObject().put("ok", true).put("snapshot", engine.getSnapshot()))
                }

                method == "POST" && path.startsWith("/api/accounts/") && path.endsWith("/reconnect") -> {
                    val id = java.net.URLDecoder.decode(path.removePrefix("/api/accounts/").removeSuffix("/reconnect"), "UTF-8")
                    engine.reconnectAccountUdp(id)
                    writeJson(output, 200, headers, JSONObject().put("ok", true).put("snapshot", engine.getSnapshot()))
                }

                method == "POST" && path.startsWith("/api/accounts/") && path.endsWith("/logout") -> {
                    val id = java.net.URLDecoder.decode(path.removePrefix("/api/accounts/").removeSuffix("/logout"), "UTF-8")
                    engine.logoutAccount(id)
                    writeJson(output, 200, headers, JSONObject().put("ok", true).put("snapshot", engine.getSnapshot()))
                }

                method == "DELETE" && path.startsWith("/api/accounts/") -> {
                    val id = java.net.URLDecoder.decode(path.removePrefix("/api/accounts/"), "UTF-8")
                    engine.removeAccount(id)
                    writeJson(output, 200, headers, JSONObject().put("ok", true).put("snapshot", engine.getSnapshot()))
                }

                method == "POST" && path == "/api/accounts/ping" -> {
                    val accountId = if (body.has("accountId") && !body.isNull("accountId")) body.optString("accountId") else null
                    val count = engine.sendManualPing(accountId)
                    writeJson(output, 200, headers, JSONObject().put("ok", true).put("count", count).put("snapshot", engine.getSnapshot()))
                }

                method == "POST" && path == "/api/accounts/disconnect-all" -> {
                    val roomId = if (body.has("roomId") && !body.isNull("roomId")) body.optString("roomId") else null
                    engine.disconnectAll(roomId)
                    writeJson(output, 200, headers, JSONObject().put("ok", true).put("snapshot", engine.getSnapshot()))
                }

                method == "POST" && path == "/api/rooms/users" -> {
                    val room = engine.fetchRoomUsers(body.optString("roomId", ""))
                    writeJson(output, 200, headers, JSONObject().put("ok", true).put("room", room).put("snapshot", engine.getSnapshot()))
                }

                method == "POST" && path == "/api/rooms/join" -> {
                    val roomId = body.optString("roomId", "")
                    val accountId = body.optString("accountId", "")
                    if (accountId.isBlank() || accountId == "ALL") {
                        val res = engine.joinRoomAll(roomId, body.optJSONObject("config"))
                        res.put("ok", true).put("snapshot", engine.getSnapshot())
                        writeJson(output, 200, headers, res)
                    } else {
                        engine.joinRoom(roomId, accountId)
                        writeJson(output, 200, headers, JSONObject().put("ok", true).put("snapshot", engine.getSnapshot()))
                    }
                }

                method == "POST" && path == "/api/rooms/leave" -> {
                    val roomId = body.optString("roomId", "")
                    val accountId = body.optString("accountId", "")
                    if (accountId.isBlank() || accountId == "ALL") {
                        val res = engine.leaveRoomAll(roomId)
                        res.put("ok", true).put("snapshot", engine.getSnapshot())
                        writeJson(output, 200, headers, res)
                    } else {
                        engine.leaveRoom(roomId, accountId)
                        writeJson(output, 200, headers, JSONObject().put("ok", true).put("snapshot", engine.getSnapshot()))
                    }
                }

                method == "POST" && path == "/api/rooms/message" -> {
                    val accountId = body.optString("accountId", "")
                    if (accountId.isBlank()) throw IllegalArgumentException("Pilih akun pengirim.")
                    val roomId = body.optString("roomId", "")
                    val content = body.optString("content", "")
                    val res = if (accountId == "ALL") {
                        engine.sendRoomMessageAll(roomId, content)
                    } else {
                        engine.sendRoomMessage(accountId, roomId, content)
                    }
                    res.put("ok", true).put("snapshot", engine.getSnapshot())
                    writeJson(output, 200, headers, res)
                }

                method == "POST" && path == "/api/rooms/slash" -> {
                    val accountId = body.optString("accountId", "")
                    if (accountId.isBlank()) throw IllegalArgumentException("Pilih akun pengirim.")
                    engine.sendSlashCommand(
                        accountId,
                        body.optString("roomId", ""),
                        body.optString("command", ""),
                        body.optString("args", ""),
                        if (body.has("target") && !body.isNull("target")) body.optString("target") else null
                    )
                    writeJson(output, 200, headers, JSONObject().put("ok", true).put("snapshot", engine.getSnapshot()))
                }

                method == "POST" && path == "/api/rooms/events/clear" -> {
                    engine.clearRoomEvents()
                    writeJson(output, 200, headers, JSONObject().put("ok", true).put("snapshot", engine.getSnapshot()))
                }

                method == "POST" && path == "/api/votekick/config" -> {
                    val cfg = engine.updateVoteKickConfig(body)
                    writeJson(output, 200, headers, JSONObject().put("ok", true).put("voteKickConfig", cfg).put("snapshot", engine.getSnapshot()))
                }

                method == "POST" && path == "/api/votekick/run" -> {
                    val res = engine.runVoteKick(body)
                    res.put("ok", true).put("snapshot", engine.getSnapshot())
                    writeJson(output, 200, headers, res)
                }

                method == "POST" && path == "/api/votekick/stop" -> {
                    engine.stopVoteKick()
                    writeJson(output, 200, headers, JSONObject().put("ok", true).put("snapshot", engine.getSnapshot()))
                }

                method == "POST" && path == "/api/votekick/autoloop/start" -> {
                    val autoLoop = engine.startAutoLoop(body)
                    writeJson(output, 200, headers, JSONObject().put("ok", true).put("autoLoop", autoLoop).put("snapshot", engine.getSnapshot()))
                }

                method == "POST" && path == "/api/votekick/autoloop/stop" -> {
                    val autoLoop = engine.stopAutoLoop()
                    writeJson(output, 200, headers, JSONObject().put("ok", true).put("autoLoop", autoLoop).put("snapshot", engine.getSnapshot()))
                }

                method == "POST" && path == "/api/votekick/suicide" -> {
                    val roomId = if (body.has("roomId") && !body.isNull("roomId")) body.optString("roomId") else null
                    val count = if (body.has("count") && !body.isNull("count")) body.optInt("count") else null
                    val res = engine.runSuicideVote(roomId, count)
                    res.put("ok", true).put("snapshot", engine.getSnapshot())
                    writeJson(output, 200, headers, res)
                }

                method == "POST" && path == "/api/votekick/timer/reset" -> {
                    val vt = engine.resetServerVoteTimer()
                    writeJson(output, 200, headers, JSONObject().put("ok", true).put("voteTimer", vt).put("snapshot", engine.getSnapshot()))
                }

                method == "POST" && path == "/api/votekick/kicked/clear" -> {
                    val username = if (body.has("username") && !body.isNull("username")) body.optString("username") else null
                    val kicked = engine.clearKickedTargets(username)
                    writeJson(output, 200, headers, JSONObject().put("ok", true).put("kickedTargets", kicked).put("snapshot", engine.getSnapshot()))
                }

                method == "POST" && path == "/api/votekick/kicked/mark" -> {
                    val username = body.optString("username", "").trim()
                    if (username.isEmpty()) throw IllegalArgumentException("Username target wajib diisi.")
                    val roomId = if (body.has("roomId") && !body.isNull("roomId")) body.optString("roomId") else null
                    engine.markTargetKicked(username, roomId)
                    writeJson(output, 200, headers, JSONObject().put("ok", true).put("snapshot", engine.getSnapshot()))
                }

                method == "POST" && path == "/api/flood/run" -> {
                    val msgs = mutableListOf<String>()
                    val mArr = body.optJSONArray("messages")
                    if (mArr != null) {
                        for (i in 0 until mArr.length()) msgs.add(mArr.optString(i, ""))
                    }
                    val floodRun = engine.startFlood(
                        rawRoomId = body.optString("roomId", ""),
                        rawMode = body.optString("mode", "flood"),
                        messages = msgs,
                        delayMs = if (body.has("delayMs") && !body.isNull("delayMs")) body.optLong("delayMs") else null,
                        delayFloodOverride = if (body.has("delayFloodMs") && !body.isNull("delayFloodMs")) body.optLong("delayFloodMs") else null,
                        delayFastrollOverride = if (body.has("delayFastrollMs") && !body.isNull("delayFastrollMs")) body.optLong("delayFastrollMs") else null,
                        delayRollfloodOverride = if (body.has("delayRollfloodMs") && !body.isNull("delayRollfloodMs")) body.optLong("delayRollfloodMs") else null
                    )
                    writeJson(output, 200, headers, JSONObject().put("ok", true).put("floodRun", floodRun).put("snapshot", engine.getSnapshot()))
                }

                method == "POST" && path == "/api/flood/stop" -> {
                    val floodRun = engine.stopFlood()
                    writeJson(output, 200, headers, JSONObject().put("ok", true).put("floodRun", floodRun).put("snapshot", engine.getSnapshot()))
                }

                method == "POST" && path == "/api/guard/login" -> {
                    val guard = engine.loginGuard(body.optString("username", ""), body.optString("password", ""))
                    writeJson(output, 200, headers, JSONObject().put("ok", true).put("guard", guard).put("snapshot", engine.getSnapshot()))
                }

                method == "POST" && path == "/api/guard/logout" -> {
                    val guard = engine.logoutGuard()
                    writeJson(output, 200, headers, JSONObject().put("ok", true).put("guard", guard).put("snapshot", engine.getSnapshot()))
                }

                method == "POST" && path == "/api/guard/enter" -> {
                    val guard = engine.enterGuardRoom(body.optString("roomId", ""))
                    writeJson(output, 200, headers, JSONObject().put("ok", true).put("guard", guard).put("snapshot", engine.getSnapshot()))
                }

                method == "POST" && path == "/api/guard/leave" -> {
                    val roomId = if (body.has("roomId") && !body.isNull("roomId")) body.optString("roomId") else null
                    val guard = engine.leaveGuardRoom(roomId)
                    writeJson(output, 200, headers, JSONObject().put("ok", true).put("guard", guard).put("snapshot", engine.getSnapshot()))
                }

                method == "POST" && path == "/api/guard/users" -> {
                    val roomId = if (body.has("roomId") && !body.isNull("roomId")) body.optString("roomId") else null
                    val guard = engine.fetchGuardRoomUsers(roomId)
                    writeJson(output, 200, headers, JSONObject().put("ok", true).put("guard", guard).put("snapshot", engine.getSnapshot()))
                }

                method == "POST" && path == "/api/guard/lists" -> {
                    val guard = engine.updateGuardLists(body)
                    writeJson(output, 200, headers, JSONObject().put("ok", true).put("guard", guard).put("snapshot", engine.getSnapshot()))
                }

                method == "POST" && path == "/api/guard/kick" -> {
                    val roomId = if (body.has("roomId") && !body.isNull("roomId")) body.optString("roomId") else null
                    val guard = engine.kickGuardTargets(roomId)
                    writeJson(output, 200, headers, JSONObject().put("ok", true).put("guard", guard).put("snapshot", engine.getSnapshot()))
                }

                method == "POST" && path == "/api/guard/ban" -> {
                    val list = mutableListOf<String>()
                    val arr = body.optJSONArray("usernames")
                    if (arr != null) {
                        for (i in 0 until arr.length()) list.add(arr.optString(i, ""))
                    }
                    val guard = engine.startGuardBanBatch(
                        action = body.optString("action", "ban"),
                        rawRoomId = if (body.has("roomId") && !body.isNull("roomId")) body.optString("roomId") else null,
                        usernames = list,
                        delayMs = if (body.has("delayMs") && !body.isNull("delayMs")) body.optLong("delayMs") else null
                    )
                    writeJson(output, 200, headers, JSONObject().put("ok", true).put("guard", guard).put("snapshot", engine.getSnapshot()))
                }

                method == "POST" && path == "/api/guard/ban/stop" -> {
                    val guard = engine.stopGuardBanBatch()
                    writeJson(output, 200, headers, JSONObject().put("ok", true).put("guard", guard).put("snapshot", engine.getSnapshot()))
                }

                method == "POST" && path == "/api/bank/login" -> {
                    val bank = engine.loginBank(body.optString("username", ""), body.optString("password", ""))
                    writeJson(output, 200, headers, JSONObject().put("ok", true).put("bank", bank).put("snapshot", engine.getSnapshot()))
                }

                method == "POST" && path == "/api/bank/logout" -> {
                    val bank = engine.logoutBank()
                    writeJson(output, 200, headers, JSONObject().put("ok", true).put("bank", bank).put("snapshot", engine.getSnapshot()))
                }

                method == "POST" && path == "/api/bank/pin" -> {
                    val target = body.optString("target", "").trim()
                    val password = body.optString("password", "")
                    val newPin = body.optString("newPin", "")
                    if (target.isEmpty() || target.equals("all", true) || target.equals("all_multi", true)) {
                        val res = engine.setTransferPinAllMulti(password, newPin)
                        writeJson(output, 200, headers, JSONObject().put("ok", true).put("result", res).put("snapshot", engine.getSnapshot()))
                    } else {
                        engine.setTransferPin(target, password, newPin)
                        writeJson(output, 200, headers, JSONObject().put("ok", true).put("snapshot", engine.getSnapshot()))
                    }
                }

                method == "POST" && path == "/api/bank/flat" -> {
                    val list = mutableListOf<Pair<Int, String>>()
                    val arr = body.optJSONArray("slotUsernames")
                    if (arr != null) {
                        for (i in 0 until arr.length()) {
                            val item = arr.optJSONObject(i) ?: continue
                            list.add(Pair(item.optInt("slotIndex", -1), item.optString("username", "")))
                        }
                    }
                    val flatRun = engine.runFlatTransfer(
                        pin = body.optString("pin", ""),
                        targetAmount = body.optDouble("targetAmount", 3.0),
                        slotUsernames = list,
                        bankUserOverride = if (body.has("bankUsername") && !body.isNull("bankUsername")) body.optString("bankUsername") else null,
                        bankPassOverride = if (body.has("bankPassword") && !body.isNull("bankPassword")) body.optString("bankPassword") else null
                    )
                    writeJson(output, 200, headers, JSONObject().put("ok", true).put("flatRun", flatRun).put("snapshot", engine.getSnapshot()))
                }

                method == "POST" && path == "/api/bank/even-out" -> {
                    val flatRun = engine.runEvenOutBalanceTroop(body.optString("pin", ""))
                    writeJson(output, 200, headers, JSONObject().put("ok", true).put("flatRun", flatRun).put("snapshot", engine.getSnapshot()))
                }

                method == "POST" && path == "/api/raw" -> {
                    val accountId = body.optString("accountId", "")
                    val payload = body.optJSONObject("payload") ?: throw IllegalArgumentException("Payload JSON tidak valid.")
                    engine.sendRawAppFrame(accountId, payload)
                    writeJson(output, 200, headers, JSONObject().put("ok", true).put("snapshot", engine.getSnapshot()))
                }

                method == "POST" && path == "/api/logs/clear" -> {
                    engine.clearLogs()
                    writeJson(output, 200, headers, JSONObject().put("ok", true).put("snapshot", engine.getSnapshot()))
                }

                else -> {
                    writeJson(output, 404, headers, JSONObject().put("ok", false).put("error", "Endpoint API tidak ditemukan."))
                }
            }
        } catch (err: Throwable) {
            writeJson(output, 400, headers, JSONObject().put("ok", false).put("error", err.message ?: "Permintaan gagal."))
        }
    }

    private fun handleLocalApiWebSocket(
        clientSocket: Socket,
        rawIn: InputStream,
        rawOut: OutputStream,
        secKey: String
    ) {
        val acceptHash = Base64.encodeToString(
            MessageDigest.getInstance("SHA-1")
                .digest((secKey + WS_GUID).toByteArray(StandardCharsets.US_ASCII)),
            Base64.NO_WRAP
        )
        val handshake = buildString {
            append("HTTP/1.1 101 Switching Protocols\r\n")
            append("Upgrade: websocket\r\n")
            append("Connection: Upgrade\r\n")
            append("Sec-WebSocket-Accept: ").append(acceptHash).append("\r\n\r\n")
        }
        rawOut.write(handshake.toByteArray(StandardCharsets.US_ASCII))
        rawOut.flush()

        val writeLock = Any()
        val closed = AtomicBoolean(false)
        var boundSession: ClientSession? = null

        fun sendFrame(opcode: Int, payload: ByteArray) {
            if (closed.get()) return
            synchronized(writeLock) {
                try {
                    rawOut.write(0x80 or (opcode and 0x0F))
                    val len = payload.size
                    when {
                        len <= 125 -> rawOut.write(len)
                        len <= 65535 -> {
                            rawOut.write(126)
                            rawOut.write((len ushr 8) and 0xFF)
                            rawOut.write(len and 0xFF)
                        }
                        else -> {
                            rawOut.write(127)
                            val l = len.toLong()
                            for (shift in 56 downTo 0 step 8) {
                                rawOut.write(((l ushr shift) and 0xFF).toInt())
                            }
                        }
                    }
                    rawOut.write(payload)
                    rawOut.flush()
                } catch (_: Throwable) {
                    closed.set(true)
                }
            }
        }

        val sendText: (String) -> Unit = { msg ->
            sendFrame(0x1, msg.toByteArray(StandardCharsets.UTF_8))
        }

        val closeConn: () -> Unit = {
            if (closed.compareAndSet(false, true)) {
                try { clientSocket.close() } catch (_: Throwable) {}
            }
        }

        try {
            val dataIn = DataInputStream(rawIn)
            val textAcc = ByteArrayOutputStream()
            while (!closed.get()) {
                val b0 = dataIn.read()
                if (b0 < 0) break
                val b1 = dataIn.read()
                if (b1 < 0) break

                val fin = (b0 and 0x80) != 0
                val opcode = b0 and 0x0F
                val masked = (b1 and 0x80) != 0
                var payloadLen = (b1 and 0x7F).toLong()
                if (payloadLen == 126L) payloadLen = dataIn.readUnsignedShort().toLong()
                else if (payloadLen == 127L) payloadLen = dataIn.readLong()
                if (payloadLen < 0 || payloadLen > 4 * 1024 * 1024) break

                val maskKey = if (masked) ByteArray(4).also { dataIn.readFully(it) } else null
                val payload = ByteArray(payloadLen.toInt())
                dataIn.readFully(payload)
                if (maskKey != null) {
                    for (i in payload.indices) {
                        payload[i] = (payload[i].toInt() xor maskKey[i % 4].toInt()).toByte()
                    }
                }

                when (opcode) {
                    0x8 -> break
                    0x9 -> sendFrame(0xA, payload)
                    0xA -> Unit
                    0x1, 0x0 -> {
                        textAcc.write(payload)
                        if (fin) {
                            val rawText = String(textAcc.toByteArray(), StandardCharsets.UTF_8)
                            textAcc.reset()
                            val parsed = try { JSONObject(rawText) } catch (_: Throwable) { continue }
                            when (parsed.optString("type")) {
                                "auth" -> {
                                    val tok = parsed.optString("token", "").trim()
                                    val cid = parsed.optString("clientId", "").trim()
                                    val sess = if (SESSION_TOKEN_RE.matches(tok)) sessions[tok] else null
                                    if (sess == null || sess.destroyed.get() || !CLIENT_ID_RE.matches(cid) || !safeEqual(sess.clientId, cid)) {
                                        sendText(JSONObject().apply {
                                            put("type", "auth_error")
                                            put("code", "SESSION_EXPIRED")
                                            put("error", "Sesi isolasi tidak valid atau telah berakhir.")
                                        }.toString())
                                        break
                                    }
                                    sess.activeWsClose?.invoke()
                                    boundSession = sess
                                    sess.activeWsSend = sendText
                                    sess.activeWsClose = closeConn
                                    sess.lastActivityAt = System.currentTimeMillis()
                                    sendText(JSONObject().put("type", "snapshot").put("data", sess.engine.getSnapshot()).toString())
                                }
                                "ping" -> {
                                    val sess = boundSession ?: continue
                                    if (sess.destroyed.get()) continue
                                    val now = System.currentTimeMillis()
                                    sess.lastActivityAt = now
                                    val pong = JSONObject().apply {
                                        put("type", "pong")
                                        put("ts", now)
                                        put("serverTimeMs", now)
                                        if (parsed.has("pingSeq") && !parsed.isNull("pingSeq")) {
                                            put("pingSeq", parsed.optLong("pingSeq"))
                                        }
                                    }
                                    sendText(pong.toString())
                                }
                                "close_session" -> {
                                    val sess = boundSession
                                    boundSession = null
                                    if (sess != null) destroySession(sess.id)
                                    break
                                }
                            }
                        }
                    }
                }
            }
        } catch (_: EOFException) {
        } catch (_: Throwable) {
        } finally {
            val sess = boundSession
            if (sess != null && sess.activeWsSend === sendText) {
                sess.activeWsSend = null
                sess.activeWsClose = null
            }
            closeConn()
        }
    }

    private fun serveAsset(output: OutputStream, rawPath: String, headOnly: Boolean) {
        val normalized = rawPath
            .replace('\\', '/')
            .split('/')
            .filter { it.isNotEmpty() && it != "." && it != ".." }
            .joinToString("/")

        if (normalized == "sw.js") {
            val unregisterJs =
                "self.addEventListener('install',function(){self.skipWaiting();});" +
                "self.addEventListener('activate',function(e){e.waitUntil(" +
                "caches.keys().then(function(ks){return Promise.all(ks.map(function(k){return caches.delete(k);}));})" +
                ".then(function(){return self.registration.unregister();})" +
                ".then(function(){return self.clients.matchAll({type:'window'});})" +
                ".then(function(cs){cs.forEach(function(c){c.navigate(c.url);});})" +
                ");});"
            val swBytes = unregisterJs.toByteArray(StandardCharsets.UTF_8)
            val header = buildString {
                append("HTTP/1.1 200 OK\r\n")
                append("Content-Type: application/javascript; charset=utf-8\r\n")
                append("Content-Length: ").append(swBytes.size).append("\r\n")
                append("Cache-Control: no-store\r\n")
                append("Connection: close\r\n\r\n")
            }
            output.write(header.toByteArray(StandardCharsets.US_ASCII))
            if (!headOnly) output.write(swBytes)
            output.flush()
            return
        }

        val candidates = mutableListOf<String>()
        if (normalized.isEmpty()) {
            candidates.add("www/index.html")
        } else {
            candidates.add("www/$normalized")
            if (!normalized.contains('.')) candidates.add("www/index.html")
        }

        var chosenPath: String? = null
        var data: ByteArray? = null
        for (candidate in candidates) {
            try {
                assets.open(candidate).use { stream ->
                    data = stream.readBytes()
                    chosenPath = candidate
                }
                if (data != null) break
            } catch (_: IOException) {
            }
        }

        val body = data
        if (body == null || chosenPath == null) {
            writeJson(output, 404, emptyMap(), JSONObject().put("ok", false).put("error", "Not Found"))
            return
        }

        val mime = guessMimeType(chosenPath!!)
        val header = buildString {
            append("HTTP/1.1 200 OK\r\n")
            append("Content-Type: ").append(mime).append("\r\n")
            append("Content-Length: ").append(body.size).append("\r\n")
            append("Cache-Control: no-cache\r\n")
            append("Connection: close\r\n\r\n")
        }
        output.write(header.toByteArray(StandardCharsets.US_ASCII))
        if (!headOnly) output.write(body)
        output.flush()
    }

    private fun handleWebSocketRelay(
        clientSocket: Socket,
        rawIn: InputStream,
        rawOut: OutputStream,
        secKey: String
    ) {
        val acceptHash = Base64.encodeToString(
            MessageDigest.getInstance("SHA-1")
                .digest((secKey + WS_GUID).toByteArray(StandardCharsets.US_ASCII)),
            Base64.NO_WRAP
        )
        val handshake = buildString {
            append("HTTP/1.1 101 Switching Protocols\r\n")
            append("Upgrade: websocket\r\n")
            append("Connection: Upgrade\r\n")
            append("Sec-WebSocket-Accept: ").append(acceptHash).append("\r\n\r\n")
        }
        rawOut.write(handshake.toByteArray(StandardCharsets.US_ASCII))
        rawOut.flush()

        val writeLock = Any()
        val closed = AtomicBoolean(false)
        val pendingMessages = ConcurrentLinkedQueue<String>()
        val upstreamReady = AtomicBoolean(false)

        fun sendFrameToClient(opcode: Int, payload: ByteArray) {
            if (closed.get()) return
            synchronized(writeLock) {
                try {
                    rawOut.write(0x80 or (opcode and 0x0F))
                    val len = payload.size
                    when {
                        len <= 125 -> rawOut.write(len)
                        len <= 65535 -> {
                            rawOut.write(126)
                            rawOut.write((len ushr 8) and 0xFF)
                            rawOut.write(len and 0xFF)
                        }
                        else -> {
                            rawOut.write(127)
                            val l = len.toLong()
                            for (shift in 56 downTo 0 step 8) {
                                rawOut.write(((l ushr shift) and 0xFF).toInt())
                            }
                        }
                    }
                    rawOut.write(payload)
                    rawOut.flush()
                } catch (_: Throwable) {
                    closed.set(true)
                }
            }
        }

        fun closeBoth() {
            if (!closed.compareAndSet(false, true)) return
            try { clientSocket.close() } catch (_: Throwable) {}
        }

        val req = Request.Builder().url("wss://developer.mig33.id/developer/ws").build()
        val upstreamWs = okHttpClient.newWebSocket(req, object : WebSocketListener() {
            override fun onOpen(webSocket: WebSocket, response: Response) {
                upstreamReady.set(true)
                while (true) {
                    val queued = pendingMessages.poll() ?: break
                    webSocket.send(queued)
                }
            }
            override fun onMessage(webSocket: WebSocket, text: String) {
                sendFrameToClient(0x1, text.toByteArray(StandardCharsets.UTF_8))
            }
            override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
                sendFrameToClient(0x8, ByteArray(0))
                webSocket.close(code, reason)
                closeBoth()
            }
            override fun onClosed(webSocket: WebSocket, code: Int, reason: String) = closeBoth()
            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                sendFrameToClient(0x8, ByteArray(0))
                closeBoth()
            }
        })

        try {
            val dataIn = DataInputStream(rawIn)
            val textAcc = ByteArrayOutputStream()
            while (!closed.get()) {
                val b0 = dataIn.read()
                if (b0 < 0) break
                val b1 = dataIn.read()
                if (b1 < 0) break
                val fin = (b0 and 0x80) != 0
                val opcode = b0 and 0x0F
                val masked = (b1 and 0x80) != 0
                var payloadLen = (b1 and 0x7F).toLong()
                if (payloadLen == 126L) payloadLen = dataIn.readUnsignedShort().toLong()
                else if (payloadLen == 127L) payloadLen = dataIn.readLong()
                if (payloadLen < 0 || payloadLen > 4 * 1024 * 1024) break
                val maskKey = if (masked) ByteArray(4).also { dataIn.readFully(it) } else null
                val payload = ByteArray(payloadLen.toInt())
                dataIn.readFully(payload)
                if (maskKey != null) {
                    for (i in payload.indices) {
                        payload[i] = (payload[i].toInt() xor maskKey[i % 4].toInt()).toByte()
                    }
                }
                when (opcode) {
                    0x8 -> { upstreamWs.close(1000, "client_close"); break }
                    0x9 -> sendFrameToClient(0xA, payload)
                    0xA -> Unit
                    0x1, 0x0 -> {
                        textAcc.write(payload)
                        if (fin) {
                            val msg = String(textAcc.toByteArray(), StandardCharsets.UTF_8)
                            textAcc.reset()
                            if (upstreamReady.get()) upstreamWs.send(msg) else pendingMessages.add(msg)
                        }
                    }
                }
            }
        } catch (_: EOFException) {
        } catch (_: Throwable) {
        } finally {
            try { upstreamWs.close(1000, "relay_end") } catch (_: Throwable) {}
            closeBoth()
        }
    }

    private fun readHttpHeaders(input: InputStream): String? {
        val buf = ByteArrayOutputStream()
        var state = 0
        while (buf.size() < 16384) {
            val b = input.read()
            if (b < 0) return null
            buf.write(b)
            state = when {
                state == 0 && b == '\r'.code -> 1
                state == 1 && b == '\n'.code -> 2
                state == 2 && b == '\r'.code -> 3
                state == 3 && b == '\n'.code -> return String(buf.toByteArray(), StandardCharsets.US_ASCII)
                b == '\r'.code -> 1
                else -> 0
            }
        }
        return null
    }

    private fun buildCorsHeaders(reqHeaders: Map<String, String>): String {
        val origin = reqHeaders["origin"]
        return buildString {
            if (!origin.isNullOrBlank()) {
                append("Access-Control-Allow-Origin: ").append(origin).append("\r\n")
            } else {
                append("Access-Control-Allow-Origin: *\r\n")
            }
            append("Access-Control-Allow-Methods: GET, POST, DELETE, OPTIONS\r\n")
            append("Access-Control-Allow-Headers: Content-Type, Authorization, X-Client-Id\r\n")
            append("Access-Control-Max-Age: 600\r\n")
            if (reqHeaders["access-control-request-private-network"] == "true") {
                append("Access-Control-Allow-Private-Network: true\r\n")
            }
        }
    }

    private fun writeCorsPreflight(output: OutputStream, reqHeaders: Map<String, String>) {
        val header = "HTTP/1.1 204 No Content\r\n" +
            buildCorsHeaders(reqHeaders) +
            "Content-Length: 0\r\nConnection: close\r\n\r\n"
        output.write(header.toByteArray(StandardCharsets.US_ASCII))
        output.flush()
    }

    private fun writeJson(output: OutputStream, status: Int, reqHeaders: Map<String, String>, json: JSONObject) {
        val statusText = when (status) {
            200 -> "OK"
            400 -> "Bad Request"
            401 -> "Unauthorized"
            403 -> "Forbidden"
            404 -> "Not Found"
            405 -> "Method Not Allowed"
            else -> "Error"
        }
        val body = json.toString().toByteArray(StandardCharsets.UTF_8)
        val header = buildString {
            append("HTTP/1.1 ").append(status).append(" ").append(statusText).append("\r\n")
            append("Content-Type: application/json; charset=utf-8\r\n")
            append(buildCorsHeaders(reqHeaders))
            append("Cache-Control: no-store, no-cache, must-revalidate, private\r\n")
            append("Content-Length: ").append(body.size).append("\r\n")
            append("Connection: close\r\n\r\n")
        }
        output.write(header.toByteArray(StandardCharsets.US_ASCII))
        output.write(body)
        output.flush()
    }

    private fun guessMimeType(path: String): String {
        val lower = path.lowercase(Locale.US)
        return when {
            lower.endsWith(".html") -> "text/html; charset=utf-8"
            lower.endsWith(".js") || lower.endsWith(".mjs") -> "application/javascript; charset=utf-8"
            lower.endsWith(".css") -> "text/css; charset=utf-8"
            lower.endsWith(".webmanifest") -> "application/manifest+json; charset=utf-8"
            lower.endsWith(".json") -> "application/json; charset=utf-8"
            lower.endsWith(".png") -> "image/png"
            lower.endsWith(".webp") -> "image/webp"
            lower.endsWith(".svg") -> "image/svg+xml"
            lower.endsWith(".ico") -> "image/x-icon"
            lower.endsWith(".woff2") -> "font/woff2"
            lower.endsWith(".woff") -> "font/woff"
            else -> "application/octet-stream"
        }
    }

    companion object {
        private const val WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
        private const val FEATURE_LOCK_PIN = "080390"
        private val SESSION_TOKEN_RE = Regex("^[a-f0-9]{64}$")
        private val CLIENT_ID_RE = Regex("^[a-zA-Z0-9_-]{16,128}$")

        @Volatile private var instance: LocalMigServer? = null
        @Volatile private var pendingAdminIdToken: String? = null
        @Volatile private var pendingAdminAccessToken: String? = null

        @Synchronized
        fun setPendingAdminToken(idToken: String?, accessToken: String?) {
            pendingAdminIdToken = idToken?.takeIf { it.isNotBlank() }
            pendingAdminAccessToken = accessToken?.takeIf { it.isNotBlank() }
        }

        fun hasPendingAdminToken(): Boolean =
            !pendingAdminIdToken.isNullOrBlank() || !pendingAdminAccessToken.isNullOrBlank()

        @Synchronized
        fun consumePendingAdminToken(): Pair<String?, String?>? {
            val idT = pendingAdminIdToken
            val accT = pendingAdminAccessToken
            if (idT.isNullOrBlank() && accT.isNullOrBlank()) return null
            pendingAdminIdToken = null
            pendingAdminAccessToken = null
            return Pair(idT, accT)
        }

        fun isRunning(): Boolean {
            val current = instance
            return current != null && current.running.get() && current.port > 0
        }

        @Synchronized
        fun ensureStarted(context: Context): Int {
            val current = instance
            if (current != null && current.port > 0) return current.port
            val server = LocalMigServer(context.applicationContext.assets)
            server.start()
            instance = server
            return server.port
        }

        @Synchronized
        fun stopInstance() {
            instance?.stop()
            instance = null
        }
    }
}
