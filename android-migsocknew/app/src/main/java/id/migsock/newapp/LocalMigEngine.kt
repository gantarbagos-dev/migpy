package id.migsock.newapp

import android.util.Base64
import okhttp3.ConnectionPool
import okhttp3.Dispatcher
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONArray
import org.json.JSONObject
import java.net.DatagramPacket
import java.net.DatagramSocket
import java.net.InetAddress
import java.net.URLEncoder
import java.nio.charset.StandardCharsets
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.TimeZone
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledExecutorService
import java.util.concurrent.ScheduledFuture
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong
import kotlin.math.abs
import kotlin.math.floor
import kotlin.math.max
import kotlin.math.min
import kotlin.random.Random

/**
 * Native Kotlin standalone MigPy engine for APK LOCALHOST mode (no Termux / no VPS required).
 * Mirrors src/engine/migPyEngine.ts API surface and snapshot schema.
 */
class LocalMigEngine {

    private val engineInstanceId = "apk-native-" + UUID.randomUUID().toString().replace("-", "").take(16)
    private val snapshotSeq = AtomicLong(1L)
    private val logSeq = AtomicLong(1L)
    private val eventSeq = AtomicLong(1L)
    private val voteRunSeq = AtomicInteger(1)
    private val voteKickRunId = AtomicLong(0L)
    private val floodRunId = AtomicLong(0L)
    private val guardBanRunId = AtomicLong(0L)
    private val destroyed = AtomicBoolean(false)

    private val httpClient = OkHttpClient.Builder()
        .dispatcher(Dispatcher().apply {
            maxRequests = 128
            maxRequestsPerHost = 64
        })
        .connectionPool(ConnectionPool(32, 2, TimeUnit.MINUTES))
        .connectTimeout(15, TimeUnit.SECONDS)
        .readTimeout(15, TimeUnit.SECONDS)
        .writeTimeout(15, TimeUnit.SECONDS)
        .build()

    private val scheduler: ScheduledExecutorService = Executors.newScheduledThreadPool(6)
    private val workerExecutor = Executors.newCachedThreadPool()

    private val accountsLock = Any()
    private val snapshotLock = Any()
    private val emitLock = Any()
    private val udpResolveLock = Any()

    private val listeners = CopyOnWriteArrayList<(JSONObject) -> Unit>()
    private val emitPending = AtomicBoolean(false)

    // Config
    @Volatile var restBaseUrl: String = "https://api.migpy.com"
    @Volatile var udpHost: String = "gateway.migpy.com"
    @Volatile var udpPort: Int = 9191
    @Volatile var authTimeoutMs: Long = 15_000L
    @Volatile var authMaxRetries: Int = 3
    @Volatile var heartbeatIntervalMs: Long = 30_000L
    @Volatile var watchdogCheckMs: Long = 10_000L
    @Volatile var watchdogTimeoutMs: Long = 90_000L
    @Volatile var joinTimeoutMs: Long = 10_000L

    @Volatile private var cachedUdpAddress: InetAddress? = null
    @Volatile private var cachedUdpHostName: String = ""
    @Volatile private var cachedUdpResolvedAtMs: Long = 0L

    private class InternalAccount(
        val id: String,
        @Volatile var slotIndex: Int?,
        @Volatile var username: String,
        @Volatile var password: String,
        @Volatile var invisible: Boolean
    ) {
        @Volatile var userId: String = username
        @Volatile var phase: String = "disconnected"
        @Volatile var token: String? = null
        @Volatile var tokenType: String = "Bearer"
        @Volatile var refreshToken: String? = null
        @Volatile var tokenExpiresAtMs: Long? = null
        val loginCookies = ConcurrentHashMap<String, String>()
        val loginHeaders = ConcurrentHashMap<String, String>()

        @Volatile var udpSocket: DatagramSocket? = null
        @Volatile var udpThread: Thread? = null
        @Volatile var udpSessionId: Long = 0L
        @Volatile var sessionKey: ByteArray? = null
        @Volatile var clientNonce: ByteArray = MigPyProtocol.randomBytes(16)
        val seq = AtomicLong(1L)
        @Volatile var cachedRoutingToken: ByteArray? = null
        @Volatile var cachedRoutingRoomId: String = ""
        @Volatile var cachedRoutingIssuedMs: Long = 0L

        val joinedRooms = ConcurrentHashMap.newKeySet<String>()
        val desiredRooms = ConcurrentHashMap.newKeySet<String>()
        @Volatile var activeRoom: String? = null
        @Volatile var balance: Double = 0.0
        @Volatile var lastError: String? = null
        @Volatile var lastErrorCode: String? = null
        @Volatile var lastPingSentAt: String? = null
        @Volatile var lastPingSentNano: Long? = null
        @Volatile var lastPongAt: String? = null
        @Volatile var lastIncomingAtMs: Long? = null
        @Volatile var latencyMs: Int? = null
        @Volatile var rttMinMs: Int? = null
        @Volatile var rttAvgMs: Int? = null
        @Volatile var jitterMs: Int? = null
        @Volatile var clockSkewMs: Int? = null
        val rttSamples = ArrayList<Int>()
        @Volatile var reconnectAttempt: Int = 0
        @Volatile var authRetryCount: Int = 0
        @Volatile var autoReconnect: Boolean = true
        @Volatile var manualDisconnect: Boolean = false
        val cooldownUntilByRoom = ConcurrentHashMap<String, Long>()
        val leftCooldownUntilByRoom = ConcurrentHashMap<String, Long>()
        @Volatile var profile: JSONObject? = null
        val messagesSent = AtomicInteger(0)
        val kicksSent = AtomicInteger(0)
        @Volatile var connectedAt: String? = null

        @Volatile var authTimer: ScheduledFuture<*>? = null
        @Volatile var reconnectTimer: ScheduledFuture<*>? = null
        @Volatile var heartbeatTimer: ScheduledFuture<*>? = null
        @Volatile var watchdogTimer: ScheduledFuture<*>? = null
        @Volatile var refreshTimer: ScheduledFuture<*>? = null
        @Volatile var pendingJoinRoom: String? = null
        @Volatile var pendingJoinCallback: ((Boolean) -> Unit)? = null
        @Volatile var pendingJoinTimer: ScheduledFuture<*>? = null
        @Volatile var leaveDelayTimer: ScheduledFuture<*>? = null
        val joinGeneration = AtomicLong(0L)
        val loginGeneration = AtomicLong(0L)
        val joinLock = Any()
        val sendLock = Any()
    }

    private val accounts = ConcurrentHashMap<String, InternalAccount>()
    private val rooms = ConcurrentHashMap<String, JSONObject>()
    private val canonicalRoomNames = ConcurrentHashMap<String, String>()
    private val roomEvents = ArrayList<JSONObject>()
    private val logs = ArrayList<JSONObject>()
    private val listLock = Any()

    // VoteKick state
    private val vkLock = Any()
    @Volatile private var vkRoomId: String = ""
    @Volatile private var vkTimerKickAllMs: Long = 2000L
    @Volatile private var vkKickLimitPerSec: Int = 50
    @Volatile private var vkDelaySocketMs: Double = 1.0
    @Volatile private var vkDelayTargetMs: Double = 5.0
    @Volatile private var vkDelayMs: Long = 0L
    @Volatile private var vkLoopCount: Int = 120
    @Volatile private var vkTargetOrder: String = "ascending"
    @Volatile private var vkKickMethod: String = "paralel"
    @Volatile private var vkTargets: List<String> = emptyList()
    @Volatile private var vkWhitelist: List<String> = emptyList()
    @Volatile private var vkSuicideEnabled: Boolean = false
    @Volatile private var vkSuicideCount: Int = 1
    @Volatile private var vkAutoKickLoop: Boolean = false

    @Volatile private var vkRunning: Boolean = false
    @Volatile private var vkSent: Int = 0
    @Volatile private var vkSucceeded: Int = 0
    @Volatile private var vkFailed: Int = 0
    @Volatile private var vkCurrentLoop: Int = 0
    @Volatile private var vkTotalLoops: Int = 0
    @Volatile private var vkStartedAt: String? = null
    @Volatile private var vkLastResult: String? = null
    private val cancelVoteKick = AtomicBoolean(false)

    // AutoLoop state
    private val autoLoopRunId = AtomicLong(0L)
    private val cancelAutoLoop = AtomicBoolean(false)
    @Volatile private var autoLoopRunning: Boolean = false
    @Volatile private var autoLoopIntervalMs: Long = 1000L
    @Volatile private var autoLoopMaxCycles: Int = 0
    @Volatile private var autoLoopCycle: Int = 0
    @Volatile private var autoLoopTotalSent: Int = 0
    @Volatile private var autoLoopStatusText: String = "Siap."
    @Volatile private var autoLoopWorkerThread: Thread? = null

    // Vote timer state
    @Volatile private var vtAwaitingReset: Boolean = false
    @Volatile private var vtRunning: Boolean = false
    @Volatile private var vtInitialMs: Long = 60_000L
    @Volatile private var vtRemainingMs: Long = 60_000L
    @Volatile private var vtDetectedLagMs: Long = 0L
    @Volatile private var vtServerDeadlineMs: Long? = null
    @Volatile private var vtUpdatedAtMs: Long = System.currentTimeMillis()
    @Volatile private var vtSource: String = "reset"
    @Volatile private var vtTriggeredKickAll: Boolean = false
    @Volatile private var vtDetectedRoomId: String? = null
    @Volatile private var vtDetectedTarget: String? = null
    @Volatile private var vtLastEventText: String? = null
    @Volatile private var vtKickAllTimer: ScheduledFuture<*>? = null

    private val kickedTargets = ConcurrentHashMap.newKeySet<String>()
    private val kickedTargetsOrdered = CopyOnWriteArrayList<String>()
    private val suicideTargetByRoom = ConcurrentHashMap<String, String>()
    private val autoSuicidedByRoom = ConcurrentHashMap<String, MutableSet<String>>()
    private val suicideVotedByKey = ConcurrentHashMap<String, MutableSet<String>>()

    // Flood state
    @Volatile private var floodRunning: Boolean = false
    @Volatile private var floodMode: String? = null
    @Volatile private var floodRoomId: String = ""
    @Volatile private var floodDelayFloodMs: Long = 2L
    @Volatile private var floodDelayFastrollMs: Long = 50L
    @Volatile private var floodDelayRollfloodMs: Long = 75L
    @Volatile private var floodSentCount: Int = 0
    @Volatile private var floodFailedCount: Int = 0
    @Volatile private var floodCurrentLoop: Int = 0
    @Volatile private var floodCurrentLineIndex: Int = 0
    @Volatile private var floodStatusText: String = "Flood siap dijalankan."
    @Volatile private var floodStartedAt: String? = null
    private val cancelFlood = AtomicBoolean(false)
    private val floodAbortCallbacks = CopyOnWriteArrayList<() -> Unit>()
    @Volatile private var floodWorkerThread: Thread? = null

    // Guard state
    @Volatile private var guardAccount: InternalAccount? = null
    @Volatile private var guardRoomId: String = ""
    @Volatile private var guardKickDelayMs: Long = 2L
    @Volatile private var guardRoomUsers: List<JSONObject> = emptyList()
    @Volatile private var guardTargets: List<String> = emptyList()
    @Volatile private var guardFilters: List<String> = emptyList()
    @Volatile private var guardAutoListingUsers: Boolean = false
    @Volatile private var guardAutoKickOnEnter: Boolean = false
    @Volatile private var guardBanRunning: Boolean = false
    @Volatile private var guardBanAction: String? = null
    @Volatile private var guardBanRoomId: String = ""
    @Volatile private var guardBanTotal: Int = 0
    @Volatile private var guardBanSent: Int = 0
    @Volatile private var guardBanFailed: Int = 0
    @Volatile private var guardBanCurrentTarget: String? = null
    @Volatile private var guardBanStatusText: String = "Siap."
    private val cancelGuardBan = AtomicBoolean(false)

    // Bank / Flat state
    @Volatile private var bankLoggedIn: Boolean = false
    @Volatile private var bankUsername: String = ""
    @Volatile private var bankPassword: String = ""
    @Volatile private var bankToken: String? = null
    @Volatile private var bankTokenType: String = "Bearer"
    @Volatile private var bankRefreshToken: String? = null
    @Volatile private var bankBalance: Double = 0.0
    @Volatile private var bankLastError: String? = null
    private val bankCookies = ConcurrentHashMap<String, String>()
    private val bankHeaders = ConcurrentHashMap<String, String>()

    @Volatile private var flatRunning: Boolean = false
    @Volatile private var flatStatusText: String = "Bank belum login."
    @Volatile private var flatTotalCount: Int = 0
    @Volatile private var flatProcessedCount: Int = 0
    @Volatile private var flatSentCount: Int = 0
    @Volatile private var flatSuccessCount: Int = 0
    @Volatile private var flatFailCount: Int = 0
    @Volatile private var flatRows: List<JSONObject> = emptyList()

    fun subscribe(listener: (JSONObject) -> Unit): () -> Unit {
        listeners.add(listener)
        return { listeners.remove(listener) }
    }

    private fun emitNow() {
        if (destroyed.get()) return
        synchronized(emitLock) {
            if (destroyed.get()) return
            val snap = getSnapshot()
            for (l in listeners) {
                try {
                    l(snap)
                } catch (_: Throwable) {
                }
            }
        }
    }

    private fun scheduleEmit(delayMs: Long = 80L) {
        if (destroyed.get()) return
        if (!emitPending.compareAndSet(false, true)) return
        try {
            scheduler.schedule(Runnable {
                emitPending.set(false)
                emitNow()
            }, delayMs, TimeUnit.MILLISECONDS)
        } catch (_: Throwable) {
            emitPending.set(false)
        }
    }

    private fun nowIso(): String {
        val sdf = SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'", Locale.US)
        sdf.timeZone = TimeZone.getTimeZone("UTC")
        return sdf.format(Date())
    }

    private fun addLog(
        direction: String,
        accountId: String,
        username: String,
        channel: String,
        frameType: String,
        opcode: Int? = null,
        payload: Any? = null
    ) {
        val entry = JSONObject().apply {
            put("id", "log-${logSeq.getAndIncrement()}")
            put("timestamp", nowIso())
            put("direction", direction)
            put("accountId", accountId)
            put("username", username)
            put("channel", channel)
            if (opcode != null) put("opcodeHex", MigPyProtocol.formatOpcodeHex(opcode))
            put("frameType", frameType)
            put("payload", payload ?: JSONObject())
        }
        synchronized(listLock) {
            logs.add(entry)
            while (logs.size > 160) {
                logs.removeAt(0)
            }
        }
    }

    private fun addRoomEvent(
        roomId: String,
        action: String,
        username: String,
        text: String,
        receivedBy: String,
        errorCode: String? = null
    ) {
        val ev = JSONObject().apply {
            put("id", "ev-${eventSeq.getAndIncrement()}")
            put("timestamp", nowIso())
            put("roomId", roomId)
            put("action", action)
            put("username", username)
            put("text", text)
            put("receivedBy", receivedBy)
            if (!errorCode.isNullOrBlank()) put("errorCode", errorCode)
        }
        synchronized(listLock) {
            roomEvents.add(ev)
            while (roomEvents.size > 200) {
                roomEvents.removeAt(0)
            }
        }
    }

    fun clearLogs() {
        synchronized(listLock) { logs.clear() }
        emitNow()
    }

    fun clearRoomEvents() {
        synchronized(listLock) { roomEvents.clear() }
        emitNow()
    }

    fun updateConfig(patch: JSONObject): JSONObject {
        if (patch.has("restBaseUrl")) {
            val raw = patch.optString("restBaseUrl", "").trim().trimEnd('/')
                .replace(Regex("/v1$", RegexOption.IGNORE_CASE), "")
            if (raw.isNotEmpty()) {
                restBaseUrl = if (raw.startsWith("http://", true) || raw.startsWith("https://", true)) raw else "https://$raw"
            }
        }
        if (patch.has("udpHost")) {
            val h = patch.optString("udpHost", "").trim()
            if (h.isNotEmpty()) {
                udpHost = h
                cachedUdpAddress = null
            }
        }
        if (patch.has("udpPort")) {
            val p = patch.optInt("udpPort", udpPort)
            if (p in 1..65535) udpPort = p
        }
        if (patch.has("authTimeoutMs")) authTimeoutMs = patch.optLong("authTimeoutMs", authTimeoutMs).coerceIn(3000L, 60000L)
        if (patch.has("authMaxRetries")) authMaxRetries = patch.optInt("authMaxRetries", authMaxRetries).coerceIn(1, 10)
        if (patch.has("heartbeatIntervalMs")) heartbeatIntervalMs = patch.optLong("heartbeatIntervalMs", heartbeatIntervalMs).coerceIn(5000L, 120000L)
        if (patch.has("watchdogCheckMs")) watchdogCheckMs = patch.optLong("watchdogCheckMs", watchdogCheckMs).coerceIn(2000L, 60000L)
        if (patch.has("watchdogTimeoutMs")) watchdogTimeoutMs = patch.optLong("watchdogTimeoutMs", watchdogTimeoutMs).coerceIn(15000L, 300000L)
        if (patch.has("joinTimeoutMs")) joinTimeoutMs = patch.optLong("joinTimeoutMs", joinTimeoutMs).coerceIn(2000L, 30000L)
        emitNow()
        return buildConfigJson()
    }

    private fun buildConfigJson(): JSONObject = JSONObject().apply {
        put("restBaseUrl", restBaseUrl)
        put("udpHost", udpHost)
        put("udpPort", udpPort)
        put("authTimeoutMs", authTimeoutMs)
        put("authMaxRetries", authMaxRetries)
        put("heartbeatIntervalMs", heartbeatIntervalMs)
        put("watchdogCheckMs", watchdogCheckMs)
        put("watchdogTimeoutMs", watchdogTimeoutMs)
        put("joinTimeoutMs", joinTimeoutMs)
    }

    // ==================== REST HELPERS ====================

    private fun parseNumericBalance(data: JSONObject): Double {
        val nestedWallet = data.optJSONObject("wallet")
        val nestedUser = data.optJSONObject("user")
        val nestedProfile = data.optJSONObject("profile")
        val candidates = listOf(
            data.opt("credit"),
            data.opt("credits"),
            data.opt("balance"),
            data.opt("balanceAfter"),
            data.opt("coin"),
            data.opt("coins"),
            nestedWallet?.opt("balance"),
            nestedWallet?.opt("credit"),
            nestedWallet?.opt("credits"),
            nestedUser?.opt("credit"),
            nestedUser?.opt("credits"),
            nestedUser?.opt("balance"),
            nestedProfile?.opt("credit"),
            nestedProfile?.opt("balance")
        )
        for (v in candidates) {
            if (v == null || v === JSONObject.NULL) continue
            when (v) {
                is Number -> {
                    val d = v.toDouble()
                    if (d.isFinite()) return d
                }
                is String -> v.trim().toDoubleOrNull()?.let { if (it.isFinite()) return it }
            }
        }
        return 0.0
    }

    private fun extractExplicitBalance(data: JSONObject): Double? {
        val keys = listOf("balanceAfter", "balance_after", "newBalance", "balance", "credits", "credit")
        for (k in keys) {
            if (!data.has(k) || data.isNull(k)) continue
            val v = data.opt(k)
            when (v) {
                is Number -> return v.toDouble()
                is String -> v.trim().toDoubleOrNull()?.let { return it }
            }
        }
        return null
    }

    private fun mergeCookies(target: ConcurrentHashMap<String, String>, response: okhttp3.Response) {
        val setCookies = response.headers("Set-Cookie")
        for (raw in setCookies) {
            val first = raw.substringBefore(';').trim()
            val eq = first.indexOf('=')
            if (eq > 0) {
                val name = first.substring(0, eq).trim()
                val value = first.substring(eq + 1).trim()
                if (value.isEmpty() || raw.contains("max-age=0", ignoreCase = true)) {
                    target.remove(name)
                } else {
                    target[name] = value
                }
            }
        }
    }

    private fun mergeSessionHeaders(target: ConcurrentHashMap<String, String>, response: okhttp3.Response, dataObj: JSONObject?) {
        val allow = setOf("x-session-id", "x-csrf-token", "x-xsrf-token", "x-device-id", "x-client-id")
        for ((k, v) in response.headers) {
            val lower = k.trim().lowercase(Locale.US)
            if (lower in allow && v.isNotBlank()) {
                target[lower] = v.trim()
            }
        }
        if (dataObj != null) {
            val sid = dataObj.optString("sessionId", "").trim()
            if (sid.isNotEmpty() && !target.containsKey("x-session-id")) target["x-session-id"] = sid
            val csrf = dataObj.optString("csrfToken", "").trim()
            if (csrf.isNotEmpty() && !target.containsKey("x-csrf-token")) target["x-csrf-token"] = csrf
        }
    }

    private fun applyAuthHeaders(
        builder: Request.Builder,
        token: String?,
        tokenType: String,
        cookies: Map<String, String>,
        loginHeaders: Map<String, String>
    ) {
        builder.header("Accept", "application/json")
        for ((k, v) in loginHeaders) {
            if (v.isNotBlank()) builder.header(k, v)
        }
        if (!token.isNullOrBlank()) {
            val scheme = if (tokenType.equals("bearer", true) || tokenType.isBlank()) "Bearer" else tokenType.trim()
            var clean = token.trim()
            while (clean.startsWith("Bearer ", true)) clean = clean.substring(7).trim()
            builder.header("Authorization", "$scheme $clean")
        }
        if (cookies.isNotEmpty()) {
            val cookieStr = cookies.entries.joinToString("; ") { "${it.key}=${it.value}" }
            builder.header("Cookie", cookieStr)
        }
    }

    private fun extractJwtSubject(jwt: String): String? {
        val parts = jwt.split('.')
        if (parts.size != 3) return null
        return try {
            val decoded = Base64.decode(parts[1], Base64.URL_SAFE or Base64.NO_PADDING or Base64.NO_WRAP)
            val obj = JSONObject(String(decoded, StandardCharsets.UTF_8))
            val sub = obj.optString("sub", "").ifBlank { obj.optString("username", "") }.trim()
            sub.ifEmpty { null }
        } catch (_: Throwable) {
            null
        }
    }

    private data class LoginResult(
        val token: String,
        val tokenType: String,
        val refreshToken: String?,
        val expiresIn: Long,
        val username: String,
        val balance: Double,
        val data: JSONObject,
        val cookies: Map<String, String>,
        val headers: Map<String, String>
    )

    private fun restLoginCall(username: String, password: String, invisible: Boolean): LoginResult {
        val payload = JSONObject().apply {
            put("username", username)
            put("password", password)
            put("invisible", invisible)
        }.toString()
        val req = Request.Builder()
            .url("$restBaseUrl/v1/login")
            .header("Content-Type", "application/json")
            .header("Accept", "application/json")
            .post(payload.toRequestBody(JSON_MEDIA))
            .build()

        httpClient.newCall(req).execute().use { resp ->
            val raw = resp.body?.string().orEmpty()
            val body = try { JSONObject(raw) } catch (_: Throwable) { JSONObject() }
            val dataObj = body.optJSONObject("data") ?: JSONObject()
            if (!resp.isSuccessful || (body.has("error") && !body.isNull("error")) || body.optString("status") != "success") {
                val errCode = body.optString("error", "HTTP_${resp.code}")
                val serverMsg = dataObj.optString("message", "").ifBlank {
                    body.optString("message", "Login REST gagal ($errCode).")
                }
                throw IllegalStateException(serverMsg)
            }
            val token = dataObj.optString("token", "")
            if (token.isEmpty()) throw IllegalStateException("Server REST tidak mengembalikan access token.")
            val tokenType = dataObj.optString("tokenType", "Bearer").ifBlank { "Bearer" }
            val refreshToken = dataObj.optString("refreshToken", "").ifBlank { null }
            val expiresIn = dataObj.optLong("expiresIn", 300L).let { if (it > 0) it else 300L }
            val confirmedUser = dataObj.optString("username", username).ifBlank { username }
            val balance = parseNumericBalance(dataObj)
            val cookies = ConcurrentHashMap<String, String>()
            val headers = ConcurrentHashMap<String, String>()
            mergeCookies(cookies, resp)
            mergeSessionHeaders(headers, resp, dataObj)
            return LoginResult(token, tokenType, refreshToken, expiresIn, confirmedUser, balance, dataObj, cookies, headers)
        }
    }

    // ==================== ACCOUNTS ====================

    private fun getOrCreateAccount(username: String, password: String, invisible: Boolean, slotIndex: Int?): InternalAccount {
        val cleanUser = username.trim()
        if (cleanUser.isEmpty()) throw IllegalArgumentException("Username wajib diisi.")
        if (password.isEmpty()) throw IllegalArgumentException("Password wajib diisi.")

        synchronized(accountsLock) {
            if (slotIndex != null) {
                for ((otherId, other) in accounts.entries.toList()) {
                    if (other.slotIndex == slotIndex && !other.username.equals(cleanUser, true)) {
                        if (other.phase == "disconnected" || other.phase == "error") {
                            other.manualDisconnect = true
                            other.autoReconnect = false
                            other.loginGeneration.incrementAndGet()
                            closeUdpSocketOnly(other)
                            other.refreshTimer?.cancel(false)
                            accounts.remove(otherId)
                        } else {
                            other.slotIndex = null
                        }
                    }
                }
            }

            val existing = accounts.values.firstOrNull { it.username.equals(cleanUser, true) }
            if (existing != null) {
                existing.password = password
                existing.invisible = invisible
                if (slotIndex != null) {
                    existing.slotIndex = slotIndex
                }
                return existing
            }

            val slug = cleanUser.lowercase(Locale.US).replace(Regex("[^a-z0-9_-]"), "")
            val suffix = UUID.randomUUID().toString().replace("-", "").take(6)
            val id = "acc-$slug-$suffix"
            val acc = InternalAccount(id, slotIndex, cleanUser, password, invisible)
            accounts[id] = acc
            return acc
        }
    }

    fun loginAccount(
        username: String,
        password: String,
        invisible: Boolean,
        slotIndex: Int?,
        connectUdp: Boolean = true,
        suppressEmit: Boolean = false
    ): JSONObject {
        val acc = getOrCreateAccount(username, password, invisible, slotIndex)
        val myLoginGen = acc.loginGeneration.incrementAndGet()
        acc.manualDisconnect = false
        acc.autoReconnect = true
        acc.lastError = null
        acc.lastErrorCode = null
        acc.phase = "rest_logging_in"
        if (suppressEmit) {
            scheduleEmit(25L)
        } else {
            emitNow()
        }

        addLog("rest", acc.id, acc.username, "REST", "POST /v1/login", payload = JSONObject().put("username", acc.username))
        try {
            val res = restLoginCall(acc.username, acc.password, acc.invisible)
            if (destroyed.get() || acc.manualDisconnect || acc.loginGeneration.get() != myLoginGen || accounts[acc.id] !== acc) {
                throw IllegalStateException("Login dibatalkan karena akun sudah logout.")
            }
            acc.username = res.username
            acc.userId = res.username
            acc.token = res.token
            acc.tokenType = res.tokenType
            acc.refreshToken = res.refreshToken
            acc.tokenExpiresAtMs = System.currentTimeMillis() + res.expiresIn * 1000L
            acc.loginCookies.clear()
            acc.loginCookies.putAll(res.cookies)
            acc.loginHeaders.clear()
            acc.loginHeaders.putAll(res.headers)
            acc.balance = res.balance
            acc.profile = JSONObject().apply {
                if (res.data.has("userLevel")) put("level", res.data.optInt("userLevel"))
                else if (res.data.has("level")) put("level", res.data.optInt("level"))
                put("credits", res.balance)
                if (res.data.has("presence")) put("presence", res.data.optString("presence"))
                if (res.data.has("role")) put("role", res.data.optString("role"))
            }
            addLog("recv", acc.id, acc.username, "REST", "POST /v1/login -> success", payload = JSONObject().put("balance", acc.balance))
            scheduleTokenRefresh(acc, res.expiresIn)
            if (connectUdp) {
                startUdpHandshake(acc, 0, suppressEmit)
            } else {
                acc.phase = "disconnected"
            }
            if (suppressEmit) {
                scheduleEmit(25L)
            } else {
                emitNow()
            }
            return mapAccountState(acc)
        } catch (err: Throwable) {
            if (!destroyed.get() && !acc.manualDisconnect && acc.loginGeneration.get() == myLoginGen && accounts[acc.id] === acc) {
                acc.phase = "error"
                acc.lastError = err.message ?: "Login gagal."
                acc.lastErrorCode = "REST_LOGIN_FAILED"
                acc.token = null
                acc.tokenType = "Bearer"
                acc.refreshToken = null
                acc.tokenExpiresAtMs = null
                acc.loginCookies.clear()
                acc.loginHeaders.clear()
                acc.balance = 0.0
                acc.profile = null
                if (suppressEmit) {
                    scheduleEmit(25L)
                } else {
                    emitNow()
                }
            }
            throw err
        }
    }

    fun loginSlotsBatch(slotsArray: JSONArray, maxSlots: Int?): JSONObject {
        val valid = mutableListOf<JSONObject>()
        for (i in 0 until slotsArray.length()) {
            val item = slotsArray.optJSONObject(i) ?: continue
            val u = item.optString("username", "").trim()
            val p = item.optString("password", "")
            if (u.isEmpty() || p.isEmpty()) continue
            valid.add(item)
        }
        if (valid.isEmpty()) {
            throw IllegalArgumentException("Isi minimal 1 username dan password.")
        }

        val seenUsers = HashSet<String>()
        val uniqueSlots = mutableListOf<JSONObject>()
        for (item in valid) {
            if (maxSlots != null && uniqueSlots.size >= maxSlots) break
            val cleanUser = item.optString("username", "").trim()
            val lower = cleanUser.lowercase(Locale.US)
            if (!seenUsers.add(lower)) continue
            val normalized = JSONObject().apply {
                put("slotIndex", if (item.has("slotIndex") && !item.isNull("slotIndex")) item.optInt("slotIndex") else JSONObject.NULL)
                put("username", cleanUser)
                put("password", item.optString("password", ""))
                put("invisible", item.optBoolean("invisible", false))
            }
            uniqueSlots.add(normalized)
        }

        val succeeded = AtomicInteger(0)
        val failedByIndex = arrayOfNulls<JSONObject>(uniqueSlots.size)
        val futures = uniqueSlots.mapIndexed { idx, item ->
            workerExecutor.submit(Runnable {
                val slotIndex = if (item.has("slotIndex") && !item.isNull("slotIndex")) item.optInt("slotIndex") else null
                val u = item.optString("username", "").trim()
                val p = item.optString("password", "")
                val inv = item.optBoolean("invisible", false)
                try {
                    loginAccount(u, p, inv, slotIndex, true, true)
                    succeeded.incrementAndGet()
                } catch (err: Throwable) {
                    failedByIndex[idx] = JSONObject()
                        .put("username", u)
                        .put("error", err.message ?: "Login gagal.")
                }
            })
        }
        emitNow()

        for (i in futures.indices) {
            try {
                futures[i].get(45, TimeUnit.SECONDS)
            } catch (err: Throwable) {
                if (failedByIndex[i] == null) {
                    failedByIndex[i] = JSONObject()
                        .put("username", uniqueSlots[i].optString("username", ""))
                        .put("error", err.message ?: "Login timeout.")
                }
            }
        }
        val failedArr = JSONArray()
        for (entry in failedByIndex) {
            if (entry != null) failedArr.put(entry)
        }
        emitNow()
        return JSONObject()
            .put("succeeded", succeeded.get())
            .put("failed", failedArr)
    }

    private fun scheduleTokenRefresh(acc: InternalAccount, expiresInSec: Long) {
        acc.refreshTimer?.cancel(false)
        val refreshDelayMs = max(30_000L, (expiresInSec - 30L) * 1000L)
        acc.refreshTimer = scheduler.schedule(Runnable {
            if (!destroyed.get() && !acc.manualDisconnect && acc.refreshToken != null) {
                try { refreshAccountToken(if (acc === guardAccount) "guard" else acc.id) } catch (_: Throwable) {}
            }
        }, refreshDelayMs, TimeUnit.MILLISECONDS)
    }

    fun refreshAccountToken(accountId: String) {
        val acc = (if (accountId == "guard") guardAccount else accounts[accountId])
            ?: throw IllegalStateException("Akun tidak ditemukan.")
        val rt = acc.refreshToken ?: throw IllegalStateException("Refresh token tidak tersedia.")
        val candidates = listOf("$restBaseUrl/v1/refresh", "$restBaseUrl/v1/auth/refresh")
        var lastErr = "Gagal refresh token."
        for (url in candidates) {
            try {
                val payload = JSONObject().put("refreshToken", rt).toString()
                val rb = Request.Builder().url(url).post(payload.toRequestBody(JSON_MEDIA))
                applyAuthHeaders(rb, acc.token, acc.tokenType, acc.loginCookies, acc.loginHeaders)
                rb.header("Content-Type", "application/json")
                val shouldStop = httpClient.newCall(rb.build()).execute().use { resp ->
                    val raw = resp.body?.string().orEmpty()
                    val body = try { JSONObject(raw) } catch (_: Throwable) { JSONObject() }
                    val data = body.optJSONObject("data") ?: JSONObject()
                    if (resp.isSuccessful) {
                        mergeCookies(acc.loginCookies, resp)
                        mergeSessionHeaders(acc.loginHeaders, resp, data)
                    }
                    if (resp.isSuccessful && body.optString("status") == "success" && data.optString("token").isNotEmpty()) {
                        if (destroyed.get() || acc.manualDisconnect || (accountId != "guard" && accounts[accountId] !== acc)) {
                            return
                        }
                        acc.token = data.optString("token")
                        data.optString("tokenType").takeIf { it.isNotBlank() }?.let { acc.tokenType = it }
                        data.optString("refreshToken").takeIf { it.isNotBlank() }?.let { acc.refreshToken = it }
                        val exp = data.optLong("expiresIn", 300L).let { if (it > 0) it else 300L }
                        acc.tokenExpiresAtMs = System.currentTimeMillis() + exp * 1000L
                        acc.cachedRoutingToken = null
                        scheduleTokenRefresh(acc, exp)
                        emitNow()
                        return
                    }
                    lastErr = data.optString("message", "Refresh gagal (${resp.code})")
                    resp.code != 404
                }
                if (shouldStop) break
            } catch (err: Throwable) {
                lastErr = err.message ?: lastErr
            }
        }
        throw IllegalStateException(lastErr)
    }

    fun reconnectAccountUdp(accountId: String) {
        val acc = (if (accountId == "guard") guardAccount else accounts[accountId])
            ?: throw IllegalStateException("Akun tidak ditemukan.")
        if (acc.token.isNullOrBlank()) throw IllegalStateException("Akun belum login REST.")
        acc.manualDisconnect = false
        acc.autoReconnect = true
        startUdpHandshake(acc, 0)
    }

    fun logoutAccount(accountId: String, suppressEmit: Boolean = false) {
        val acc = accounts[accountId] ?: return
        acc.loginGeneration.incrementAndGet()
        acc.manualDisconnect = true
        acc.autoReconnect = false
        val roomsToLeave = HashSet<String>()
        roomsToLeave.addAll(acc.joinedRooms)
        roomsToLeave.addAll(acc.desiredRooms)
        acc.activeRoom?.let { if (it.isNotBlank()) roomsToLeave.add(it) }
        acc.pendingJoinRoom?.let { if (it.isNotBlank()) roomsToLeave.add(it) }
        for (roomId in roomsToLeave) {
            try {
                leaveRoom(roomId, acc.id, true)
            } catch (_: Throwable) {
            }
        }
        acc.refreshTimer?.cancel(false)
        acc.refreshTimer = null
        closeUdpSocketOnly(acc)
        acc.token = null
        acc.tokenType = "Bearer"
        acc.refreshToken = null
        acc.tokenExpiresAtMs = null
        acc.loginCookies.clear()
        acc.loginHeaders.clear()
        acc.balance = 0.0
        acc.latencyMs = null
        acc.rttMinMs = null
        acc.rttAvgMs = null
        acc.jitterMs = null
        acc.clockSkewMs = null
        acc.lastPingSentAt = null
        acc.lastPingSentNano = null
        acc.lastPongAt = null
        acc.lastIncomingAtMs = null
        acc.lastError = null
        acc.lastErrorCode = null
        acc.connectedAt = null
        acc.profile = null
        synchronized(acc.rttSamples) { acc.rttSamples.clear() }
        acc.joinedRooms.clear()
        acc.desiredRooms.clear()
        acc.activeRoom = null
        acc.phase = "disconnected"
        if (!suppressEmit) {
            emitNow()
        }
    }

    fun removeAccount(accountId: String) {
        logoutAccount(accountId, true)
        accounts.remove(accountId)
        emitNow()
    }

    fun disconnectAll(roomId: String?) {
        val fallbackRooms = LinkedHashMap<String, String>()
        fun addFallbackRoom(r: String?) {
            val clean = r?.trim().orEmpty()
            if (clean.isNotEmpty()) {
                val lower = clean.lowercase(Locale.US)
                if (!fallbackRooms.containsKey(lower)) fallbackRooms[lower] = clean
            }
        }
        addFallbackRoom(roomId)
        addFallbackRoom(vkRoomId)
        for (roomKey in rooms.keys.toList()) {
            addFallbackRoom(roomKey)
        }

        val targets = accounts.values.sortedWith(
            compareBy({ it.slotIndex ?: Int.MAX_VALUE }, { it.username.lowercase(Locale.US) })
        )
        val roomsByAccId = HashMap<String, List<String>>()

        for (acc in targets) {
            acc.loginGeneration.incrementAndGet()
            acc.manualDisconnect = true
            acc.autoReconnect = false
            val perAccRooms = LinkedHashMap<String, String>()
            fun pushRoom(r: String?) {
                val clean = r?.trim().orEmpty()
                if (clean.isNotEmpty()) {
                    val lower = clean.lowercase(Locale.US)
                    if (!perAccRooms.containsKey(lower)) perAccRooms[lower] = clean
                }
            }
            for (r in acc.joinedRooms.toList()) pushRoom(r)
            pushRoom(acc.activeRoom)
            pushRoom(acc.pendingJoinRoom)
            for (r in acc.desiredRooms.toList()) pushRoom(r)
            for (r in fallbackRooms.values) pushRoom(r)
            roomsByAccId[acc.id] = perAccRooms.values.toList()

            acc.joinGeneration.incrementAndGet()
            acc.leaveDelayTimer?.cancel(false)
            acc.leaveDelayTimer = null
            cancelAccountPendingJoin(acc, false)
            acc.joinedRooms.clear()
            acc.desiredRooms.clear()
            acc.activeRoom = null
            acc.balance = 0.0
        }

        // Stop duel/flood state just like server mode
        cancelVoteKick.set(true)
        voteKickRunId.incrementAndGet()
        vkRunning = false
        abortAutoLoopInternal(updateStatus = true)
        resetVoteTimerInternal()
        kickedTargets.clear()
        kickedTargetsOrdered.clear()
        suicideTargetByRoom.clear()
        autoSuicidedByRoom.clear()
        suicideVotedByKey.clear()
        rooms.clear()
        abortPendingFloodRuns()

        var sentLeave = false
        val readyTargets = targets.filter { it.phase == "ready" && it.udpSocket != null && it.udpSessionId != 0L && it.sessionKey != null }
        for ((idx, acc) in readyTargets.withIndex()) {
            acc.cachedRoutingToken = null
            val roomList = roomsByAccId[acc.id].orEmpty()
            for (targetRoom in roomList) {
                try {
                    val ok = sendAuthenticatedFrame(
                        acc,
                        MigPyProtocol.OP_LEAVE,
                        21,
                        MigPyProtocol.encodeRoomRefBody(targetRoom),
                        true,
                        targetRoom,
                        "OP_LEAVE",
                        true
                    )
                    if (ok) sentLeave = true
                } catch (_: Throwable) {
                }
            }
            if (!destroyed.get() && idx < readyTargets.size - 1 && roomList.isNotEmpty()) {
                sleepQuiet(25L)
            }
        }
        if (sentLeave && !destroyed.get()) {
            sleepQuiet(100L)
        }

        synchronized(accountsLock) {
            for (id in accounts.keys.toList()) {
                logoutAccount(id, true)
            }
            accounts.clear()
        }
        emitNow()
    }

    // ==================== UDP HANDSHAKE & LOOP ====================

    private fun resolveUdpAddress(): InetAddress {
        val now = System.currentTimeMillis()
        val cached = cachedUdpAddress
        if (cached != null && cachedUdpHostName == udpHost && now - cachedUdpResolvedAtMs < 60_000L) {
            return cached
        }
        synchronized(udpResolveLock) {
            val nowInner = System.currentTimeMillis()
            val cachedInner = cachedUdpAddress
            if (cachedInner != null && cachedUdpHostName == udpHost && nowInner - cachedUdpResolvedAtMs < 60_000L) {
                return cachedInner
            }
            val resolved = InetAddress.getByName(udpHost)
            cachedUdpAddress = resolved
            cachedUdpHostName = udpHost
            cachedUdpResolvedAtMs = nowInner
            return resolved
        }
    }

    private fun closeUdpSocketOnly(acc: InternalAccount) {
        acc.authTimer?.cancel(false); acc.authTimer = null
        acc.reconnectTimer?.cancel(false); acc.reconnectTimer = null
        acc.heartbeatTimer?.cancel(false); acc.heartbeatTimer = null
        acc.watchdogTimer?.cancel(false); acc.watchdogTimer = null
        acc.leaveDelayTimer?.cancel(false); acc.leaveDelayTimer = null
        cancelAccountPendingJoin(acc, false)
        val sock = acc.udpSocket
        acc.udpSocket = null
        acc.udpSessionId = 0L
        acc.sessionKey = null
        acc.cachedRoutingToken = null
        try { sock?.close() } catch (_: Throwable) {}
    }

    private fun startUdpHandshake(acc: InternalAccount, retryAttempt: Int, suppressEmit: Boolean = false) {
        if (destroyed.get() || acc.manualDisconnect || acc.token.isNullOrBlank()) return
        closeUdpSocketOnly(acc)
        acc.authRetryCount = retryAttempt
        acc.phase = "udp_hello"
        acc.clientNonce = MigPyProtocol.randomBytes(16)
        if (suppressEmit) scheduleEmit(25L) else emitNow()

        val sock = try {
            DatagramSocket().apply {
                soTimeout = 0
                receiveBufferSize = 256 * 1024
                sendBufferSize = 256 * 1024
            }
        } catch (err: Throwable) {
            handleAuthFailure(acc, "Gagal membuka socket UDP: ${err.message}")
            return
        }
        acc.udpSocket = sock

        val recvThread = Thread({
            val buf = ByteArray(65535)
            while (!destroyed.get() && acc.udpSocket === sock && !sock.isClosed) {
                try {
                    val pkt = DatagramPacket(buf, buf.size)
                    sock.receive(pkt)
                    val data = pkt.data.copyOfRange(pkt.offset, pkt.offset + pkt.length)
                    if (acc.udpSocket === sock) {
                        handleUdpDatagram(acc, data)
                    }
                } catch (_: Throwable) {
                    if (acc.udpSocket !== sock || sock.isClosed) break
                }
            }
        }, "migpy-udp-${acc.username}").apply { isDaemon = true }
        acc.udpThread = recvThread
        recvThread.start()

        acc.authTimer = scheduler.schedule(Runnable {
            if (acc.udpSocket === sock && acc.phase != "ready") {
                handleAuthFailure(acc, "Timeout autentikasi UDP ke $udpHost:$udpPort pada tahap ${acc.phase}.")
            }
        }, authTimeoutMs, TimeUnit.MILLISECONDS)

        val token = acc.token ?: return
        val helloBody = MigPyProtocol.encodeHelloBody(token, acc.clientNonce)
        val helloEnv = MigPyProtocol.encodeEnvelopeV4(
            opcode = MigPyProtocol.OP_HELLO,
            flags = 0,
            sessionId = 0L,
            sequence = 0L,
            bodyFieldNumber = 10,
            bodyBytes = helloBody
        )
        sendDatagram(acc, helloEnv, MigPyProtocol.OP_HELLO, "OP_HELLO (v4)")
    }

    private fun handleAuthFailure(acc: InternalAccount, reason: String) {
        closeUdpSocketOnly(acc)
        if (destroyed.get() || acc.manualDisconnect) {
            acc.phase = "disconnected"
            emitNow()
            return
        }
        val nextRetry = acc.authRetryCount + 1
        if (nextRetry < authMaxRetries) {
            val backoff = 2000L * (1L shl acc.authRetryCount.coerceAtMost(4))
            acc.phase = "reconnecting"
            acc.lastError = "$reason Mencoba ulang ($nextRetry/$authMaxRetries)..."
            emitNow()
            acc.reconnectTimer = scheduler.schedule(Runnable {
                if (!destroyed.get() && !acc.manualDisconnect && !acc.token.isNullOrBlank()) {
                    startUdpHandshake(acc, nextRetry)
                }
            }, backoff, TimeUnit.MILLISECONDS)
            return
        }
        acc.phase = "error"
        acc.lastError = reason
        acc.lastErrorCode = "UDP_AUTH_FAILED"
        emitNow()
    }

    private fun sendDatagram(acc: InternalAccount, packet: ByteArray, opcode: Int, frameType: String, skipLog: Boolean = false): Boolean {
        val sock = acc.udpSocket ?: return false
        return try {
            val addr = resolveUdpAddress()
            val dp = DatagramPacket(packet, packet.size, addr, udpPort)
            synchronized(acc.sendLock) {
                sock.send(dp)
            }
            if (!skipLog && opcode != MigPyProtocol.OP_HEARTBEAT) {
                addLog("send", acc.id, acc.username, "UDP", frameType, opcode)
            }
            true
        } catch (err: Throwable) {
            if (!skipLog) addLog("system", acc.id, acc.username, "UDP", "send.error", opcode, JSONObject().put("error", err.message ?: "send fail"))
            false
        }
    }

    private fun getOrCreateRoutingToken(acc: InternalAccount, roomId: String): ByteArray {
        val sk = acc.sessionKey ?: return ByteArray(0)
        val now = System.currentTimeMillis()
        val cached = acc.cachedRoutingToken
        if (cached != null && cached.isNotEmpty() && acc.cachedRoutingRoomId == roomId && now - acc.cachedRoutingIssuedMs < 240_000L) {
            return cached
        }
        val rt = MigPyProtocol.encodeRoutingToken(acc.udpSessionId, acc.userId, roomId, sk)
        acc.cachedRoutingToken = rt
        acc.cachedRoutingRoomId = roomId
        acc.cachedRoutingIssuedMs = now
        return rt
    }

    private fun sendAuthenticatedFrame(
        acc: InternalAccount,
        opcode: Int,
        bodyFieldNumber: Int,
        bodyBytes: ByteArray,
        reliable: Boolean,
        roomId: String,
        frameType: String,
        skipLog: Boolean = false
    ): Boolean {
        val sk = acc.sessionKey ?: return false
        if (acc.udpSocket == null || acc.udpSessionId == 0L) return false
        val seqVal = acc.seq.getAndIncrement()
        val rt = getOrCreateRoutingToken(acc, roomId)
        val packet = MigPyProtocol.buildAuthenticatedEnvelopeV4(
            sessionKey = sk,
            opcode = opcode,
            reliable = reliable,
            sessionId = acc.udpSessionId,
            sequence = seqVal,
            ack = 0L,
            userId = acc.userId,
            roomId = roomId,
            bodyFieldNumber = bodyFieldNumber,
            bodyBytes = bodyBytes,
            routingToken = rt
        )
        return sendDatagram(acc, packet, opcode, frameType, skipLog)
    }

    private fun extractBody(env: Map<Int, MigPyProtocol.ProtoEntry>, fields: List<Int>): ByteArray {
        for (f in fields) {
            val b = env[f]?.bytes
            if (b != null && b.isNotEmpty()) return b
        }
        return ByteArray(0)
    }

    private fun handleUdpDatagram(acc: InternalAccount, raw: ByteArray) {
        if (destroyed.get() || acc.manualDisconnect || (acc !== guardAccount && accounts[acc.id] !== acc)) return
        val env = MigPyProtocol.parseProtobufMap(raw)
        val opcode = env[2]?.varint?.toInt() ?: 0
        acc.lastIncomingAtMs = System.currentTimeMillis()

        when (opcode) {
            MigPyProtocol.OP_CHALLENGE -> {
                acc.phase = "udp_challenge"
                val challengeBuf = env[12]?.bytes ?: ByteArray(0)
                val challengeMap = MigPyProtocol.parseProtobufMap(challengeBuf)
                val cookie = challengeMap[1]?.bytes ?: ByteArray(16)
                val proofBody = MigPyProtocol.encodeHelloProofBody(cookie, acc.clientNonce, acc.token ?: "")
                val proofEnv = MigPyProtocol.encodeEnvelopeV4(
                    opcode = MigPyProtocol.OP_HELLO_PROOF,
                    flags = 0,
                    sessionId = 0L,
                    sequence = 0L,
                    bodyFieldNumber = 11,
                    bodyBytes = proofBody
                )
                sendDatagram(acc, proofEnv, MigPyProtocol.OP_HELLO_PROOF, "OP_HELLO_PROOF (v4)")
                scheduleEmit(25)
            }

            MigPyProtocol.OP_HELLO_OK -> {
                acc.authTimer?.cancel(false)
                acc.authTimer = null
                val sid = env[4]?.varint ?: 0L
                val okBuf = env[13]?.bytes ?: ByteArray(0)
                val okFields = MigPyProtocol.parseProtobufMap(okBuf)
                val sk = okFields[2]?.bytes
                val uid = okFields[5]?.bytes?.let { String(it, StandardCharsets.UTF_8).replace("\u0000", "").trim() }?.ifEmpty { acc.username } ?: acc.username
                if (sid == 0L || sk == null || sk.isEmpty()) {
                    handleAuthFailure(acc, "OP_HELLO_OK tidak membawa session_id / session_key valid.")
                    return
                }
                acc.udpSessionId = sid
                acc.sessionKey = sk
                acc.userId = uid
                acc.cachedRoutingToken = null
                acc.phase = "ready"
                acc.authRetryCount = 0
                acc.reconnectAttempt = 0
                acc.connectedAt = nowIso()
                acc.lastError = null
                acc.lastErrorCode = null
                addLog("recv", acc.id, acc.username, "UDP", "OP_HELLO_OK (CONNECTED)", opcode, JSONObject().put("sessionId", sid.toULong().toString()))
                startKeepAlive(acc)
                emitNow()
                try { sendPingForAccount(acc) } catch (_: Throwable) {}
                for (r in acc.desiredRooms.toList()) {
                    if (findMatchingJoinedRoom(acc, r) == null) {
                        try { joinRoomInternal(acc, r) } catch (_: Throwable) {}
                    }
                }
            }

            MigPyProtocol.OP_PONG -> {
                acc.lastPongAt = nowIso()
                val sentNano = acc.lastPingSentNano
                if (sentNano != null) {
                    val rttMs = max(1, ((System.nanoTime() - sentNano) / 1_000_000L).toInt())
                    acc.lastPingSentNano = null
                    acc.latencyMs = rttMs
                    synchronized(acc.rttSamples) {
                        acc.rttSamples.add(rttMs)
                        if (acc.rttSamples.size > 16) acc.rttSamples.removeAt(0)
                        acc.rttMinMs = acc.rttSamples.minOrNull()
                        acc.rttAvgMs = acc.rttSamples.average().toInt()
                        if (acc.rttSamples.size >= 2) {
                            var diffSum = 0
                            for (i in 1 until acc.rttSamples.size) {
                                diffSum += abs(acc.rttSamples[i] - acc.rttSamples[i - 1])
                            }
                            acc.jitterMs = diffSum / (acc.rttSamples.size - 1)
                        }
                    }
                }
                scheduleEmit(100)
            }

            MigPyProtocol.OP_ERROR -> {
                val errBuf = extractBody(env, listOf(15, 20, 12))
                val errMap = MigPyProtocol.parseProtobufMap(errBuf)
                val msg = errMap[2]?.bytes?.let { String(it, StandardCharsets.UTF_8) }
                    ?: errMap[1]?.bytes?.let { String(it, StandardCharsets.UTF_8) }
                    ?: "Gateway menolak perintah / handshake."
                addLog("recv", acc.id, acc.username, "UDP", "OP_ERROR", opcode, JSONObject().put("message", msg))
                if (acc.phase != "ready") {
                    handleAuthFailure(acc, "Gateway error (132): $msg")
                } else {
                    if (msg.contains("NOT_IN_ROOM", true) || msg.contains("SESSION", true) || msg.contains("TOKEN", true)) {
                        acc.cachedRoutingToken = null
                    }
                    acc.lastError = msg
                    scheduleEmit(80)
                }
            }

            MigPyProtocol.OP_ROOM_STATE -> {
                val stateBuf = extractBody(env, listOf(22, 20, 21, 25))
                val stateJson = if (stateBuf.isNotEmpty()) MigPyProtocol.decodeAppEventJson(stateBuf) else null
                val stateMap = if (stateJson == null) MigPyProtocol.parseProtobufMap(stateBuf) else emptyMap()
                val roomFromState = if (stateJson != null) {
                    val d = stateJson.optJSONObject("data")
                    d?.optString("roomId")?.ifBlank { d.optString("room_id").ifBlank { d.optString("room") } }
                        ?.ifBlank { stateJson.optString("roomId") } ?: ""
                } else {
                    stateMap[1]?.bytes?.let { String(it, StandardCharsets.UTF_8).replace("\u0000", "").trim() } ?: ""
                }
                val roomId = roomFromState.ifBlank { acc.pendingJoinRoom ?: acc.activeRoom ?: "unknown" }
                val leftUntil = acc.leftCooldownUntilByRoom[roomId.lowercase(Locale.US)] ?: 0L
                val isWanted = acc.desiredRooms.any { roomsLooselyMatch(it, roomId) }
                if (!isWanted && System.currentTimeMillis() < leftUntil) {
                    sendAuthenticatedFrame(acc, MigPyProtocol.OP_LEAVE, 21, MigPyProtocol.encodeRoomRefBody(roomId), true, roomId, "OP_LEAVE", true)
                    return
                }
                if (roomFromState.isNotBlank()) {
                    canonicalRoomNames[roomFromState.lowercase(Locale.US)] = roomFromState
                    acc.pendingJoinRoom?.let { canonicalRoomNames[it.lowercase(Locale.US)] = roomFromState }
                }
                acc.joinedRooms.removeIf { it != roomId && roomsLooselyMatch(it, roomId) }
                acc.joinedRooms.add(roomId)
                acc.desiredRooms.add(roomId)
                acc.activeRoom = roomId
                acc.cachedRoutingToken = null
                resolvePendingJoin(acc, roomId, true)

                val members = if (stateJson == null) MigPyProtocol.parseRoomStateMembers(stateBuf) else emptyList()
                if (members.isNotEmpty()) {
                    val seen = HashSet<String>()
                    val usersArr = JSONArray()
                    for (m in members) {
                        val lower = m.username.lowercase(Locale.US)
                        if (seen.add(lower)) {
                            usersArr.put(JSONObject().apply {
                                put("username", m.username)
                                put("role", m.role)
                                if (m.badge.isNotEmpty()) put("badge", m.badge)
                            })
                        }
                    }
                    if (acc === guardAccount) {
                        val uList = mutableListOf<JSONObject>()
                        val targetLower = guardTargets.map { it.lowercase(Locale.US) }.toSet()
                        for (i in 0 until usersArr.length()) {
                            val obj = usersArr.optJSONObject(i) ?: continue
                            if (obj.optString("username").lowercase(Locale.US) !in targetLower) uList.add(obj)
                        }
                        if (uList.isNotEmpty() && guardRoomUsers.isEmpty()) guardRoomUsers = uList
                        if (guardTargets.isNotEmpty() && guardAutoKickOnEnter) {
                            workerExecutor.execute { try { kickGuardTargets(roomId) } catch (_: Throwable) {} }
                        }
                    }
                }
                if (!vkRunning) {
                    addRoomEvent(roomId, "joined", acc.username, "Bergabung ke room $roomId (${members.size} pengguna).", acc.username)
                }
                scheduleEmit(if (floodRunning || vkRunning) 120L else 40L)
            }

            MigPyProtocol.OP_ROOM_EVENT, MigPyProtocol.OP_APP_EVENT, MigPyProtocol.OP_KICK_VOTE_STATUS, MigPyProtocol.OP_KICK_RESULT -> {
                val bodyBuf = extractBody(env, listOf(22, 20, 25))
                val jsonEv = if (bodyBuf.isNotEmpty()) MigPyProtocol.decodeAppEventJson(bodyBuf) else null
                if (jsonEv != null) {
                    handleIncomingJsonEvent(acc, jsonEv)
                    return
                }
                val sub = MigPyProtocol.parseProtobufMap(bodyBuf)
                val strings = MigPyProtocol.extractPrintableStrings(bodyBuf)
                val roomId = sub[1]?.bytes?.let { String(it, StandardCharsets.UTF_8).replace("\u0000", "").trim() }?.ifBlank { null }
                    ?: acc.activeRoom ?: vkRoomId.ifBlank { "system" }
                val wireSub = sub[2]?.bytes?.let { MigPyProtocol.parseProtobufMap(it) } ?: emptyMap()
                val text = wireSub[5]?.bytes?.let { String(it, StandardCharsets.UTF_8) }
                    ?: wireSub[4]?.bytes?.let { String(it, StandardCharsets.UTF_8) }
                    ?: sub[4]?.bytes?.let { String(it, StandardCharsets.UTF_8) }
                    ?: strings.firstOrNull { it != roomId } ?: MigPyProtocol.opcodeName(opcode)
                val sender = wireSub[6]?.bytes?.let { String(it, StandardCharsets.UTF_8) }
                    ?: sub[3]?.bytes?.let { String(it, StandardCharsets.UTF_8) } ?: "room"
                val combined = (listOf(text) + strings).joinToString(" ").trim()
                handleIncomingTextNotice(acc, roomId, sender, text, combined, opcode)
            }
        }
    }

    private fun handleIncomingJsonEvent(acc: InternalAccount, json: JSONObject) {
        val data = json.optJSONObject("data") ?: json
        val roomId = data.optString("roomId").ifBlank { data.optString("room_id").ifBlank { acc.activeRoom ?: vkRoomId.ifBlank { "system" } } }
        val text = data.optString("message").ifBlank { data.optString("text").ifBlank { data.optString("content").ifBlank { json.optString("event") } } }
        val sender = data.optString("username").ifBlank { data.optString("sender").ifBlank { "room" } }
        handleIncomingTextNotice(acc, roomId, sender, text, "$text ${json}", MigPyProtocol.OP_APP_EVENT)
    }

    private fun handleIncomingTextNotice(acc: InternalAccount, roomId: String, sender: String, text: String, combined: String, opcode: Int) {
        val lower = combined.lowercase(Locale.US)
        if (opcode == MigPyProtocol.OP_KICK_RESULT || lower.contains("has been kicked") || lower.contains("telah dikeluarkan")) {
            val matched = extractTargetFromNotice(combined, roomId)
            if (matched != null) {
                markTargetKicked(matched, roomId)
            }
            if (vtRunning) resetVoteTimerInternal()
        } else if (lower.contains("vote") && lower.contains("kick")) {
            val target = extractTargetFromNotice(combined, roomId)
            val secMatch = Regex("(\\d{1,3})\\s*(?:s|sec|second|detik)", RegexOption.IGNORE_CASE).find(combined)
            val durationMs = (secMatch?.groupValues?.get(1)?.toLongOrNull() ?: 60L).coerceIn(10L, 180L) * 1000L
            startDetectedVoteTimer(roomId, target, durationMs, text)
            if (target != null && vkSuicideEnabled) {
                val selfMatch = accounts.values.any { it.phase == "ready" && it.username.equals(target, true) }
                if (selfMatch) {
                    suicideTargetByRoom[roomId.lowercase(Locale.US)] = target
                    workerExecutor.execute { try { runSuicideVote(roomId, vkSuicideCount) } catch (_: Throwable) {} }
                }
            }
        }
        val action = when {
            opcode == MigPyProtocol.OP_KICK_RESULT -> "kicked"
            lower.contains("joined") || lower.contains("entered") -> "joined"
            lower.contains("left") -> "left"
            else -> "message"
        }
        if (action == "joined" && acc === guardAccount && guardAutoKickOnEnter && sender.isNotBlank()) {
            val isTarget = guardTargets.any { it.equals(sender, true) } || guardFilters.any { sender.contains(it, true) }
            if (isTarget) {
                workerExecutor.execute { sendGuardKick(roomId, sender) }
            }
        }
        if (!vkRunning && !floodRunning && text.isNotBlank()) {
            addRoomEvent(roomId, action, sender, text, acc.username)
            scheduleEmit(120L)
        }
    }

    private fun extractTargetFromNotice(text: String, roomId: String): String? {
        val candidates = mutableListOf<String>()
        candidates.addAll(vkTargets)
        for (acc in accounts.values) candidates.add(acc.username)
        rooms[roomId]?.optJSONArray("users")?.let { arr ->
            for (i in 0 until arr.length()) arr.optJSONObject(i)?.optString("username")?.let { candidates.add(it) }
        }
        val lower = text.lowercase(Locale.US)
        return candidates.firstOrNull { it.length >= 2 && lower.contains(it.lowercase(Locale.US)) }
    }

    private fun startDetectedVoteTimer(roomId: String, target: String?, durationMs: Long, text: String) {
        val now = System.currentTimeMillis()
        vtRunSeqIncrement()
        vtAwaitingReset = false
        vtRunning = true
        vtInitialMs = durationMs
        vtRemainingMs = durationMs
        vtServerDeadlineMs = now + durationMs
        vtUpdatedAtMs = now
        vtSource = "server_vote"
        vtTriggeredKickAll = false
        vtDetectedRoomId = roomId
        vtDetectedTarget = target
        vtLastEventText = text
        scheduleKickAllOnVoteTimer(roomId, durationMs)
        emitNow()
    }

    private fun vtRunSeqIncrement() = voteRunSeq.incrementAndGet()

    private fun scheduleKickAllOnVoteTimer(roomId: String, durationMs: Long) {
        vtKickAllTimer?.cancel(false)
        val triggerInMs = max(50L, durationMs - vkTimerKickAllMs.coerceAtLeast(0L))
        vtKickAllTimer = scheduler.schedule(Runnable {
            if (!destroyed.get() && vtRunning && !vtTriggeredKickAll && vkTargets.isNotEmpty()) {
                vtTriggeredKickAll = true
                emitNow()
                workerExecutor.execute {
                    try { runVoteKick(JSONObject().put("roomId", roomId)) } catch (_: Throwable) {}
                }
            }
        }, triggerInMs, TimeUnit.MILLISECONDS)
    }

    private fun resetVoteTimerInternal() {
        vtKickAllTimer?.cancel(false)
        vtKickAllTimer = null
        vtRunSeqIncrement()
        vtAwaitingReset = false
        vtRunning = false
        vtInitialMs = 60_000L
        vtRemainingMs = 60_000L
        vtServerDeadlineMs = null
        vtUpdatedAtMs = System.currentTimeMillis()
        vtSource = "reset"
        vtTriggeredKickAll = false
        vtDetectedRoomId = null
        vtDetectedTarget = null
        vtLastEventText = null
    }

    fun resetServerVoteTimer(): JSONObject {
        resetVoteTimerInternal()
        emitNow()
        return buildVoteTimerJson()
    }

    private fun startKeepAlive(acc: InternalAccount) {
        acc.heartbeatTimer?.cancel(false)
        acc.watchdogTimer?.cancel(false)
        acc.heartbeatTimer = scheduler.scheduleAtFixedRate({
            if (destroyed.get() || acc.phase != "ready") return@scheduleAtFixedRate
            try { sendPingForAccount(acc) } catch (_: Throwable) {}
        }, heartbeatIntervalMs, heartbeatIntervalMs, TimeUnit.MILLISECONDS)

        acc.watchdogTimer = scheduler.scheduleAtFixedRate({
            if (destroyed.get() || acc.manualDisconnect || acc.phase != "ready") return@scheduleAtFixedRate
            val last = acc.lastIncomingAtMs ?: return@scheduleAtFixedRate
            if (System.currentTimeMillis() - last > watchdogTimeoutMs && acc.autoReconnect) {
                startUdpHandshake(acc, 0)
            }
        }, watchdogCheckMs, watchdogCheckMs, TimeUnit.MILLISECONDS)
    }

    private fun sendPingForAccount(acc: InternalAccount): Boolean {
        if (acc.phase != "ready" || acc.udpSocket == null || acc.sessionKey == null) return false
        acc.lastPingSentAt = nowIso()
        acc.lastPingSentNano = System.nanoTime()
        val body = MigPyProtocol.encodePingBody(MigPyProtocol.randomBytes(8))
        return sendAuthenticatedFrame(acc, MigPyProtocol.OP_PING, 14, body, false, acc.activeRoom ?: "", "OP_PING", true)
    }

    fun sendManualPing(accountId: String?): Int {
        var count = 0
        if (!accountId.isNullOrBlank() && accountId != "ALL") {
            val acc = if (accountId == "guard") guardAccount else accounts[accountId]
            if (acc != null && sendPingForAccount(acc)) count++
        } else {
            for (acc in accounts.values) {
                if (sendPingForAccount(acc)) count++
            }
        }
        emitNow()
        return count
    }

    // ==================== ROOMS ====================

    private fun roomsLooselyMatch(a: String, b: String): Boolean {
        val na = a.trim().lowercase(Locale.US)
        val nb = b.trim().lowercase(Locale.US)
        if (na.isEmpty() || nb.isEmpty()) return false
        if (na == nb) return true
        return na.replace(Regex("[^a-z0-9]"), "") == nb.replace(Regex("[^a-z0-9]"), "")
    }

    private fun findMatchingJoinedRoom(acc: InternalAccount, roomId: String): String? {
        return acc.joinedRooms.firstOrNull { roomsLooselyMatch(it, roomId) }
    }

    private fun resolveCanonicalRoom(roomId: String): String {
        val clean = roomId.trim()
        return canonicalRoomNames[clean.lowercase(Locale.US)] ?: clean
    }

    private fun cancelAccountPendingJoin(acc: InternalAccount, ok: Boolean = false) {
        val cb: ((Boolean) -> Unit)?
        synchronized(acc.joinLock) {
            acc.pendingJoinTimer?.cancel(false)
            acc.pendingJoinTimer = null
            cb = acc.pendingJoinCallback
            acc.pendingJoinCallback = null
            acc.pendingJoinRoom = null
        }
        cb?.invoke(ok)
    }

    private fun resolvePendingJoin(acc: InternalAccount, roomId: String, ok: Boolean) {
        val cb: (Boolean) -> Unit
        synchronized(acc.joinLock) {
            val currentCb = acc.pendingJoinCallback ?: return
            val pending = acc.pendingJoinRoom ?: ""
            if (pending.isEmpty() || roomsLooselyMatch(pending, roomId)) {
                acc.pendingJoinTimer?.cancel(false)
                acc.pendingJoinTimer = null
                acc.pendingJoinCallback = null
                acc.pendingJoinRoom = null
                cb = currentCb
            } else {
                return
            }
        }
        cb.invoke(ok)
    }

    private fun joinRoomInternal(
        acc: InternalAccount,
        rawRoomId: String,
        waitMs: Long = 0L,
        abortOnFloodCancel: Boolean = false,
        floodRunCheckId: Long? = null
    ): Boolean {
        val roomId = resolveCanonicalRoom(rawRoomId)
        if (roomId.isEmpty() || acc.phase != "ready") return false
        if (abortOnFloodCancel && (destroyed.get() || cancelFlood.get() || (floodRunCheckId != null && floodRunId.get() != floodRunCheckId))) {
            return false
        }
        acc.joinGeneration.incrementAndGet()
        acc.leaveDelayTimer?.cancel(false)
        acc.leaveDelayTimer = null
        acc.desiredRooms.add(roomId)
        acc.leftCooldownUntilByRoom.remove(roomId.lowercase(Locale.US))
        val body = MigPyProtocol.encodeRoomRefBody(roomId)
        if (waitMs <= 0L) {
            return sendAuthenticatedFrame(acc, MigPyProtocol.OP_JOIN, 21, body, true, roomId, "OP_JOIN", floodRunning)
        }
        val done = java.util.concurrent.CountDownLatch(1)
        val okRef = AtomicBoolean(false)
        val abortHook: () -> Unit = {
            cancelAccountPendingJoin(acc, false)
            done.countDown()
        }
        synchronized(acc.joinLock) {
            acc.pendingJoinTimer?.cancel(false)
            acc.pendingJoinRoom = roomId
            acc.pendingJoinCallback = { ok ->
                okRef.set(ok)
                done.countDown()
            }
            acc.pendingJoinTimer = scheduler.schedule(Runnable {
                resolvePendingJoin(acc, roomId, false)
            }, waitMs, TimeUnit.MILLISECONDS)
        }
        if (abortOnFloodCancel) {
            floodAbortCallbacks.add(abortHook)
        }
        try {
            if (abortOnFloodCancel && (destroyed.get() || cancelFlood.get() || (floodRunCheckId != null && floodRunId.get() != floodRunCheckId))) {
                cancelAccountPendingJoin(acc, false)
                return false
            }
            sendAuthenticatedFrame(acc, MigPyProtocol.OP_JOIN, 21, body, true, roomId, "OP_JOIN", floodRunning)
            try {
                done.await(waitMs + 200L, TimeUnit.MILLISECONDS)
            } catch (_: InterruptedException) {
                cancelAccountPendingJoin(acc, false)
            }
        } finally {
            if (abortOnFloodCancel) {
                floodAbortCallbacks.remove(abortHook)
            }
            synchronized(acc.joinLock) {
                if (acc.pendingJoinRoom == roomId && done.count == 0L) {
                    acc.pendingJoinTimer?.cancel(false)
                    acc.pendingJoinTimer = null
                    acc.pendingJoinCallback = null
                    acc.pendingJoinRoom = null
                }
            }
        }
        return okRef.get()
    }

    fun joinRoom(roomId: String, accountId: String) {
        val acc = accounts[accountId] ?: throw IllegalStateException("Akun tidak ditemukan.")
        if (acc.phase != "ready") throw IllegalStateException("Akun ${acc.username} belum ready.")
        joinRoomInternal(acc, roomId)
        emitNow()
    }

    private fun resetDuelState(clearAllRooms: Boolean = true, roomIdLower: String = "") {
        vkRunning = false
        vkSent = 0
        vkSucceeded = 0
        vkFailed = 0
        vkCurrentLoop = 0
        vkTotalLoops = 0
        vkStartedAt = null
        vkLastResult = null
        vkTargets = emptyList()
        kickedTargets.clear()
        kickedTargetsOrdered.clear()
        suicideTargetByRoom.clear()
        autoSuicidedByRoom.clear()
        suicideVotedByKey.clear()
        if (clearAllRooms) {
            rooms.clear()
        } else if (roomIdLower.isNotEmpty()) {
            rooms.keys.filter { it.lowercase(Locale.US) == roomIdLower || roomsLooselyMatch(it, roomIdLower) }
                .forEach { rooms.remove(it) }
        }
        resetVoteTimerInternal()
    }

    fun joinRoomAll(roomId: String, configPatch: JSONObject?): JSONObject {
        val clean = roomId.trim()
        if (clean.isEmpty()) throw IllegalArgumentException("Nama Room wajib diisi.")

        val ready = getSortedReadyAccounts()
        val prevRoomId = vkRoomId.trim()
        val hadOtherSocketRoom = ready.any { acc ->
            acc.joinedRooms.any { !roomsLooselyMatch(it, clean) } ||
                (acc.activeRoom != null && !roomsLooselyMatch(acc.activeRoom!!, clean))
        }
        val isSameRoom = !hadOtherSocketRoom && prevRoomId.isNotEmpty() && roomsLooselyMatch(prevRoomId, clean)

        rooms.clear()
        if (configPatch != null) {
            val nextPatch = JSONObject(configPatch.toString())
            nextPatch.put("roomId", clean)
            if (!isSameRoom) {
                nextPatch.put("targets", JSONArray())
            }
            updateVoteKickConfig(nextPatch)
        } else {
            synchronized(vkLock) { vkRoomId = clean }
        }
        if (!isSameRoom) {
            cancelVoteKick.set(true)
            voteKickRunId.incrementAndGet()
            vkRunning = false
            abortAutoLoopInternal(updateStatus = true)
            synchronized(vkLock) { vkTargets = emptyList() }
            kickedTargets.clear()
            kickedTargetsOrdered.clear()
            suicideTargetByRoom.clear()
            autoSuicidedByRoom.clear()
            suicideVotedByKey.clear()
        }
        resetVoteTimerInternal()

        if (ready.isEmpty()) {
            emitNow()
            throw IllegalStateException("Belum ada akun dengan sesi UDP ready.")
        }

        val cooldownUntil = System.currentTimeMillis() + 10_000L
        var sent = 0
        for ((idx, acc) in ready.withIndex()) {
            acc.leaveDelayTimer?.cancel(false)
            acc.leaveDelayTimer = null
            acc.joinGeneration.incrementAndGet()
            cancelAccountPendingJoin(acc, false)

            // Leave old non-matching rooms when switching rooms
            val oldRooms = (acc.joinedRooms.toList() + acc.desiredRooms.toList() + listOfNotNull(acc.activeRoom))
                .map { it.trim() }
                .filter { it.isNotEmpty() && !roomsLooselyMatch(it, clean) }
                .distinctBy { it.lowercase(Locale.US) }
            for (oldRoom in oldRooms) {
                acc.leftCooldownUntilByRoom[oldRoom.lowercase(Locale.US)] = cooldownUntil
                try {
                    sendAuthenticatedFrame(
                        acc,
                        MigPyProtocol.OP_LEAVE,
                        21,
                        MigPyProtocol.encodeRoomRefBody(oldRoom),
                        true,
                        oldRoom,
                        "OP_LEAVE",
                        true
                    )
                } catch (_: Throwable) {}
            }
            acc.joinedRooms.removeIf { !roomsLooselyMatch(it, clean) }
            acc.desiredRooms.removeIf { !roomsLooselyMatch(it, clean) }
            if (acc.activeRoom != null && !roomsLooselyMatch(acc.activeRoom!!, clean)) {
                acc.activeRoom = acc.joinedRooms.firstOrNull()
                acc.cachedRoutingToken = null
            }
            acc.leftCooldownUntilByRoom.keys.filter { roomsLooselyMatch(it, clean) }
                .forEach { acc.leftCooldownUntilByRoom.remove(it) }

            if (joinRoomInternal(acc, clean)) sent++
            if (idx < ready.size - 1 && ready.size > 10) sleepQuiet(20L)
        }
        emitNow()
        return JSONObject()
            .put("joined", sent)
            .put("joinedCount", sent)
            .put("totalReady", ready.size)
            .put("total", ready.size)
    }

    fun leaveRoom(roomId: String, accountId: String, skipEmit: Boolean = false) {
        val acc = accounts[accountId] ?: return
        val rawTrim = roomId.trim()
        val clean = resolveCanonicalRoom(rawTrim)
        if (clean.isEmpty()) return
        acc.desiredRooms.removeIf { roomsLooselyMatch(it, clean) || (rawTrim.isNotEmpty() && roomsLooselyMatch(it, rawTrim)) }
        acc.joinedRooms.removeIf { roomsLooselyMatch(it, clean) || (rawTrim.isNotEmpty() && roomsLooselyMatch(it, rawTrim)) }
        val currentActive = acc.activeRoom
        if (currentActive != null && (roomsLooselyMatch(currentActive, clean) || (rawTrim.isNotEmpty() && roomsLooselyMatch(currentActive, rawTrim)))) {
            acc.activeRoom = acc.joinedRooms.firstOrNull()
            acc.cachedRoutingToken = null
        }
        val cooldownUntil = System.currentTimeMillis() + 5000L
        acc.leftCooldownUntilByRoom[clean.lowercase(Locale.US)] = cooldownUntil
        if (rawTrim.isNotEmpty()) {
            acc.leftCooldownUntilByRoom[rawTrim.lowercase(Locale.US)] = cooldownUntil
        }
        sendAuthenticatedFrame(acc, MigPyProtocol.OP_LEAVE, 21, MigPyProtocol.encodeRoomRefBody(clean), true, clean, "OP_LEAVE", skipEmit)
        if (!skipEmit) emitNow()
    }

    fun leaveRoomAll(roomId: String): JSONObject {
        val clean = roomId.trim()
        val roomLower = clean.lowercase(Locale.US)
        cancelVoteKick.set(true)
        voteKickRunId.incrementAndGet()
        abortAutoLoopInternal(updateStatus = true)

        val targets = accounts.values.sortedWith(
            compareBy({ it.slotIndex ?: Int.MAX_VALUE }, { it.username.lowercase(Locale.US) })
        )
        if (targets.isEmpty()) {
            val hadDuelState = rooms.isNotEmpty() || vkTargets.isNotEmpty() || kickedTargets.isNotEmpty() || vkRunning || vkSent > 0
            if (hadDuelState) {
                resetDuelState(clearAllRooms = true, roomIdLower = roomLower)
                emitNow()
                return JSONObject().put("remaining", 0).put("totalReady", 0).put("leftCount", 0).put("total", 0)
            }
            throw IllegalStateException("Belum ada akun yang terdaftar atau aktif.")
        }

        val cooldownUntil = System.currentTimeMillis() + 10_000L
        val allRoomNames = LinkedHashSet<String>()
        var sent = 0
        var readyCount = 0

        for (acc in targets) {
            if (acc.phase == "ready") readyCount++
            acc.leaveDelayTimer?.cancel(false)
            acc.leaveDelayTimer = null
            acc.joinGeneration.incrementAndGet()
            val roomsToLeave = LinkedHashSet<String>()
            if (clean.isNotEmpty()) roomsToLeave.add(clean)
            acc.joinedRooms.forEach { if (it.isNotBlank()) roomsToLeave.add(it) }
            acc.desiredRooms.forEach { if (it.isNotBlank()) roomsToLeave.add(it) }
            acc.activeRoom?.let { if (it.isNotBlank()) roomsToLeave.add(it) }
            acc.pendingJoinRoom?.let { if (it.isNotBlank()) roomsToLeave.add(it) }
            rooms.keys.forEach { if (it.isNotBlank()) roomsToLeave.add(it) }

            cancelAccountPendingJoin(acc, false)
            acc.joinedRooms.clear()
            acc.desiredRooms.clear()
            acc.activeRoom = null
            acc.cachedRoutingToken = null
            for (r in roomsToLeave) {
                acc.leftCooldownUntilByRoom[r.lowercase(Locale.US)] = cooldownUntil
                allRoomNames.add(r)
            }
            if (acc.phase == "ready" && acc.udpSocket != null && acc.udpSessionId != 0L && acc.sessionKey != null) {
                for (r in roomsToLeave) {
                    val resolved = resolveCanonicalRoom(r)
                    if (resolved.isNotEmpty()) {
                        try {
                            sendAuthenticatedFrame(
                                acc,
                                MigPyProtocol.OP_LEAVE,
                                21,
                                MigPyProtocol.encodeRoomRefBody(resolved),
                                true,
                                resolved,
                                "OP_LEAVE",
                                true
                            )
                        } catch (_: Throwable) {}
                    }
                }
                sent++
            }
        }

        if (floodRunning) {
            abortPendingFloodRuns()
            floodStatusText = if (clean.isNotEmpty()) {
                "Semua socket leave $clean ($floodSentCount terkirim)."
            } else {
                "Semua socket leave room ($floodSentCount terkirim)."
            }
        }

        resetDuelState(clearAllRooms = true, roomIdLower = roomLower)
        vkLastResult = "Dihentikan oleh LEAVE ALL."
        val summaryRoom = clean.ifEmpty { allRoomNames.firstOrNull() ?: "room" }
        addRoomEvent(
            summaryRoom,
            "left",
            "${targets.size} socket",
            "LEAVE ALL: ${targets.size} socket keluar dari room $summaryRoom.",
            "system"
        )
        emitNow()
        return JSONObject()
            .put("remaining", 0)
            .put("totalReady", readyCount)
            .put("leftCount", sent)
            .put("total", readyCount)
    }

    fun fetchRoomUsers(rawRoomId: String): JSONObject {
        val requested = rawRoomId.trim()
        if (requested.isEmpty()) throw IllegalArgumentException("Nama ROOM wajib diisi.")
        val authAcc = accounts.values.firstOrNull { !it.token.isNullOrBlank() }
            ?: guardAccount?.takeIf { !it.token.isNullOrBlank() }
            ?: throw IllegalStateException("Login minimal 1 akun terlebih dahulu untuk mengambil LIST USER.")

        val candidates = listOf(resolveCanonicalRoom(requested), requested).distinct()
        var lastError = "Gagal mengambil daftar user room \"$requested\"."
        for (wire in candidates) {
            val encoded = URLEncoder.encode(wire, "UTF-8").replace("+", "%20")
            val rb = Request.Builder().url("$restBaseUrl/v1/rooms/$encoded/users").get()
            applyAuthHeaders(rb, authAcc.token, authAcc.tokenType, authAcc.loginCookies, authAcc.loginHeaders)
            try {
                httpClient.newCall(rb.build()).execute().use { resp ->
                    val raw = resp.body?.string().orEmpty()
                    val body = try { JSONObject(raw) } catch (_: Throwable) { JSONObject() }
                    if (!resp.isSuccessful) {
                        val d = body.optJSONObject("data")
                        lastError = d?.optString("message")?.ifBlank { null } ?: "Gagal mengambil daftar user (${resp.code})"
                        return@use
                    }
                    val dataObj = body.optJSONObject("data")
                    val serverRoomId = dataObj?.optString("roomId")?.ifBlank { dataObj.optString("room_id").ifBlank { wire } } ?: wire
                    val serverRoomName = dataObj?.optString("roomName")?.ifBlank { dataObj.optString("name").ifBlank { requested } } ?: requested
                    canonicalRoomNames[requested.lowercase(Locale.US)] = serverRoomId
                    canonicalRoomNames[serverRoomId.lowercase(Locale.US)] = serverRoomId
                    val rawUsers = extractUsersArray(body)
                    val seen = HashSet<String>()
                    val list = mutableListOf<JSONObject>()
                    for (i in 0 until rawUsers.length()) {
                        val item = rawUsers.opt(i)
                        val username = when (item) {
                            is String -> item.trim()
                            is JSONObject -> item.optString("username").ifBlank { item.optString("name").ifBlank { item.optString("user") } }.trim()
                            else -> ""
                        }
                        if (username.isEmpty() || !seen.add(username.lowercase(Locale.US))) continue
                        val obj = JSONObject().put("username", username)
                        if (item is JSONObject) {
                            if (item.has("role")) obj.put("role", item.opt("role"))
                            if (item.has("level")) obj.put("level", item.optInt("level"))
                            else if (item.has("userLevel")) obj.put("level", item.optInt("userLevel"))
                            if (item.has("status")) obj.put("status", item.optString("status"))
                            if (item.has("badge")) obj.put("badge", item.optString("badge"))
                        }
                        list.add(obj)
                    }
                    list.sortBy { it.optString("username").lowercase(Locale.US) }
                    val usersJson = JSONArray()
                    for (u in list) usersJson.put(u)
                    val details = JSONObject().apply {
                        put("roomId", serverRoomId)
                        put("roomName", serverRoomName)
                        put("owner", dataObj?.optString("owner", "") ?: "")
                        put("description", dataObj?.optString("description", "") ?: "")
                        put("users", usersJson)
                        put("updatedAt", nowIso())
                        put("queriedBy", authAcc.username)
                    }
                    rooms.keys.filter { it != serverRoomId && roomsLooselyMatch(it, serverRoomId) }.forEach { rooms.remove(it) }
                    rooms[serverRoomId] = details
                    emitNow()
                    return details
                }
            } catch (err: Throwable) {
                lastError = err.message ?: lastError
            }
        }
        throw IllegalStateException(lastError)
    }

    private fun extractUsersArray(body: JSONObject): JSONArray {
        body.optJSONArray("users")?.let { return it }
        val data = body.optJSONObject("data")
        if (data != null) {
            data.optJSONArray("users")?.let { return it }
            data.optJSONArray("members")?.let { return it }
            data.optJSONArray("participants")?.let { return it }
        }
        body.optJSONArray("data")?.let { return it }
        return JSONArray()
    }

    fun sendRoomMessage(accountId: String, rawRoomId: String, content: String, skipEmit: Boolean = false): JSONObject {
        val acc = accounts[accountId] ?: throw IllegalStateException("Akun tidak ditemukan.")
        val roomId = resolveCanonicalRoom(rawRoomId.ifBlank { acc.activeRoom ?: "" })
        val text = content.trim()
        if (roomId.isEmpty() || text.isEmpty()) throw IllegalArgumentException("Room dan pesan wajib diisi.")
        if (acc.phase != "ready") throw IllegalStateException("Akun ${acc.username} belum ready.")
        val sent = if (text.startsWith("/kick ", ignoreCase = true)) {
            val parts = text.substring(6).trim().split(Regex("\\s+"), limit = 2)
            val target = parts.getOrNull(0).orEmpty()
            val reason = parts.getOrNull(1)
            sendKickCommand(acc, roomId, target, reason, skipEmit)
        } else if (text.startsWith("/")) {
            val parts = text.substring(1).trim().split(Regex("\\s+"), limit = 2)
            val cmd = parts.getOrNull(0).orEmpty()
            val args = parts.getOrNull(1).orEmpty()
            sendSlashCommandInternal(acc, roomId, cmd, args, null)
        } else {
            val body = MigPyProtocol.encodeRoomMessageBody(roomId, text)
            sendAuthenticatedFrame(acc, MigPyProtocol.OP_ROOM_MESSAGE, 22, body, true, roomId, "OP_ROOM_MESSAGE", skipEmit)
        }
        if (sent) acc.messagesSent.incrementAndGet()
        if (!skipEmit) emitNow()
        return JSONObject().put("sentCount", if (sent) 1 else 0)
    }

    fun sendRoomMessageAll(rawRoomId: String, content: String): JSONObject {
        val roomId = rawRoomId.trim()
        if (roomId.isEmpty()) throw IllegalArgumentException("Nama Room wajib diisi.")
        val text = content.trim()
        if (text.isEmpty()) throw IllegalArgumentException("Isi pesan tidak boleh kosong.")
        val ready = getSortedReadyAccounts()
        if (ready.isEmpty()) throw IllegalStateException("Belum ada socket UDP yang siap.")
        val paceMs = when {
            ready.size > 10 -> 35L
            ready.size > 1 -> 15L
            else -> 0L
        }
        val kind = if (text.startsWith("/")) "slash_command" else "text"
        var sentCount = 0
        var failedCount = 0
        for ((idx, acc) in ready.withIndex()) {
            if (destroyed.get()) break
            try {
                val res = sendRoomMessage(acc.id, roomId, text, true)
                val s = res.optInt("sentCount", 0)
                sentCount += s
                if (s == 0) failedCount++
            } catch (_: Throwable) {
                failedCount++
            }
            if (paceMs > 0L && idx < ready.size - 1 && !destroyed.get()) {
                sleepQuiet(paceMs)
            }
        }
        emitNow()
        return JSONObject()
            .put("kind", kind)
            .put("sentCount", sentCount)
            .put("failedCount", failedCount)
            .put("totalReady", ready.size)
            .put("total", ready.size)
    }

    fun sendSlashCommand(accountId: String, roomId: String, command: String, args: String, target: String?) {
        val acc = (if (accountId == "guard") guardAccount else accounts[accountId])
            ?: throw IllegalStateException("Akun tidak ditemukan.")
        sendSlashCommandInternal(acc, resolveCanonicalRoom(roomId), command, args, target)
        emitNow()
    }

    private fun sendSlashCommandInternal(acc: InternalAccount, roomId: String, command: String, args: String, target: String?): Boolean {
        val body = MigPyProtocol.encodeSlashCommandProtobuf(roomId, command, args, target)
        return sendAuthenticatedFrame(acc, MigPyProtocol.OP_SLASH_COMMAND, 20, body, true, roomId, "OP_SLASH_COMMAND")
    }

    private fun sendKickCommand(acc: InternalAccount, roomId: String, target: String, reason: String?, skipLog: Boolean = false): Boolean {
        val resolvedRoom = findMatchingJoinedRoom(acc, roomId) ?: resolveCanonicalRoom(roomId)
        val body = MigPyProtocol.encodeKickCommandBody(resolvedRoom, target, acc.username, reason)
        val ok = sendAuthenticatedFrame(acc, MigPyProtocol.OP_KICK, 20, body, true, resolvedRoom, "OP_KICK", skipLog)
        if (ok) acc.kicksSent.incrementAndGet()
        return ok
    }

    fun sendRawAppFrame(accountId: String, payload: JSONObject) {
        val acc = accounts[accountId] ?: throw IllegalStateException("Akun tidak ditemukan.")
        val body = MigPyProtocol.encodeAppFrameProtobuf(payload)
        sendAuthenticatedFrame(acc, MigPyProtocol.OP_APP_FRAME, 20, body, true, acc.activeRoom ?: "", "OP_APP_FRAME")
        emitNow()
    }

    // ==================== VOTEKICK / KICKALL / SUICIDE ====================

    fun updateVoteKickConfig(patch: JSONObject): JSONObject {
        synchronized(vkLock) {
            if (patch.has("roomId")) vkRoomId = patch.optString("roomId", "").trim()
            if (patch.has("timerKickAllMs")) {
                val v = patch.optLong("timerKickAllMs", vkTimerKickAllMs)
                vkTimerKickAllMs = v.coerceIn(0L, 600_000L)
            }
            if (patch.has("kickLimitPerSec")) vkKickLimitPerSec = patch.optInt("kickLimitPerSec", vkKickLimitPerSec).coerceIn(1, 500)
            if (patch.has("delaySocketMs")) {
                val raw = patch.optDouble("delaySocketMs", vkDelaySocketMs)
                if (raw.isFinite()) vkDelaySocketMs = (kotlin.math.round(raw.coerceIn(0.0, 10_000.0) * 10_000.0) / 10_000.0)
            }
            if (patch.has("delayTargetMs")) {
                val raw = patch.optDouble("delayTargetMs", vkDelayTargetMs)
                if (raw.isFinite()) vkDelayTargetMs = (kotlin.math.round(raw.coerceIn(0.0, 10_000.0) * 10_000.0) / 10_000.0)
            }
            if (patch.has("delayMs")) vkDelayMs = patch.optLong("delayMs", vkDelayMs).coerceIn(0L, 10_000L)
            if (patch.has("loopCount")) vkLoopCount = patch.optInt("loopCount", vkLoopCount).coerceIn(1, 5000)
            if (patch.has("targetOrder")) {
                val o = patch.optString("targetOrder", vkTargetOrder)
                if (o == "ascending" || o == "descending" || o == "random") vkTargetOrder = o
            }
            if (patch.has("kickMethod")) {
                val m = patch.optString("kickMethod", vkKickMethod)
                if (m == "paralel" || m == "wave" || m == "rotary") vkKickMethod = m
            }
            if (patch.has("targets")) {
                vkTargets = jsonStringArrayToList(patch.optJSONArray("targets"))
            }
            if (patch.has("whitelist")) {
                vkWhitelist = jsonStringArrayToList(patch.optJSONArray("whitelist"))
            }
            if (patch.has("suicideEnabled")) {
                val next = patch.optBoolean("suicideEnabled", vkSuicideEnabled)
                if (next && !vkSuicideEnabled) {
                    autoSuicidedByRoom.clear()
                    suicideVotedByKey.clear()
                }
                vkSuicideEnabled = next
            }
            if (patch.has("suicideCount")) vkSuicideCount = patch.optInt("suicideCount", vkSuicideCount).coerceIn(1, 10)
            if (patch.has("autoKickLoop")) vkAutoKickLoop = patch.optBoolean("autoKickLoop", vkAutoKickLoop)
        }
        emitNow()
        return buildVoteKickConfigJson()
    }

    private fun getSortedReadyAccounts(): List<InternalAccount> {
        return accounts.values
            .filter { it.phase == "ready" && it.udpSocket != null && it.sessionKey != null }
            .sortedWith(compareBy({ it.slotIndex ?: Int.MAX_VALUE }, { it.username.lowercase(Locale.US) }))
    }

    fun markTargetKicked(username: String, roomId: String? = null) {
        val clean = username.trim()
        if (clean.isEmpty()) return
        val lower = clean.lowercase(Locale.US)
        if (kickedTargets.add(lower)) {
            kickedTargetsOrdered.add(clean)
        }
        if (!roomId.isNullOrBlank()) {
            addRoomEvent(roomId, "kicked", clean, "$clean telah dikeluarkan.", "system")
        }
        scheduleEmit(60L)
    }

    fun clearKickedTargets(username: String?): JSONArray {
        if (!username.isNullOrBlank()) {
            val lower = username.trim().lowercase(Locale.US)
            kickedTargets.remove(lower)
            kickedTargetsOrdered.removeIf { it.lowercase(Locale.US) == lower }
        } else {
            kickedTargets.clear()
            kickedTargetsOrdered.clear()
            autoSuicidedByRoom.clear()
            suicideVotedByKey.clear()
        }
        emitNow()
        return buildKickedTargetsArray()
    }

    private fun orderTargets(list: List<String>, order: String): List<String> = when (order) {
        "descending" -> list.sortedByDescending { it.lowercase(Locale.US) }
        "random" -> list.shuffled()
        else -> list.sortedBy { it.lowercase(Locale.US) }
    }

    private fun collectEligibleKickTargets(roomId: String): List<String> {
        val whitelistSet = vkWhitelist.map { it.lowercase(Locale.US) }.toSet()
        val selfSet = accounts.values.map { it.username.lowercase(Locale.US) }.toSet()
        val seen = HashSet<String>()
        val out = mutableListOf<String>()
        for (rawT in vkTargets) {
            val clean = rawT.trim()
            val lower = clean.lowercase(Locale.US)
            if (clean.isEmpty() || lower in whitelistSet || lower in selfSet || !seen.add(lower)) continue
            out.add(clean)
            if (out.size >= 10) break
        }
        if (vkSuicideEnabled) {
            val roomKey = roomId.lowercase(Locale.US)
            val used = autoSuicidedByRoom.getOrPut(roomKey) { ConcurrentHashMap.newKeySet() }
            val detected = suicideTargetByRoom[roomKey]
            if (!detected.isNullOrBlank() && used.size < vkSuicideCount && detected.lowercase(Locale.US) !in used) {
                val dl = detected.lowercase(Locale.US)
                if (seen.add(dl)) out.add(detected)
            }
        }
        return out
    }

    private fun executeVoteKickInternal(
        roomId: String,
        myRunId: Long,
        skipWhenEmpty: Boolean = false
    ): Int {
        val ready = getSortedReadyAccounts()
        if (ready.isEmpty()) {
            throw IllegalStateException("Socket Ready: 0. Login dan pastikan koneksi UDP berhasil.")
        }
        val eligibleInitial = collectEligibleKickTargets(roomId)
        if (eligibleInitial.isEmpty()) {
            if (skipWhenEmpty) {
                vkLastResult = "Auto KickAll dilewati: belum ada TARGET aktif (tap user di daftar USER atau tunggu vote lawan)."
                scheduleEmit(40L)
                return 0
            }
            throw IllegalStateException("Daftar TARGET kosong (tap user di daftar USER atau aktifkan Suicide).")
        }
        val rawInitial = eligibleInitial.filter { it.lowercase(Locale.US) !in kickedTargets }
        if (rawInitial.isEmpty()) {
            if (skipWhenEmpty) {
                vkLastResult = "Auto KickAll dilewati: semua target yang dipilih sudah ditandai KICKED."
                scheduleEmit(40L)
                return 0
            }
            throw IllegalStateException("Semua target yang dipilih sudah ditandai KICKED.")
        }

        var localSent = 0
        try {
            var loop = 1
            var rotaryIdx = 0
            while (!destroyed.get() && !cancelVoteKick.get() && voteKickRunId.get() == myRunId) {
                if (!vkAutoKickLoop && loop > vkLoopCount) break
                val eligible = collectEligibleKickTargets(roomId)
                    .filter { it.lowercase(Locale.US) !in kickedTargets }
                if (eligible.isEmpty()) {
                    vkLastResult = "Semua target selesai."
                    break
                }
                val ordered = orderTargets(eligible, vkTargetOrder)
                val activeReady = getSortedReadyAccounts()
                if (activeReady.isEmpty()) {
                    vkLastResult = "Berhenti: tidak ada socket ready."
                    break
                }

                vkCurrentLoop = loop
                vkTotalLoops = if (vkAutoKickLoop) 0 else vkLoopCount
                vkLastResult = if (vkAutoKickLoop) {
                    "Auto Loop putaran #$loop ($vkKickMethod)..."
                } else {
                    "Putaran $loop/$vkLoopCount ($vkKickMethod)..."
                }
                scheduleEmit(80L)

                val sockDelay = vkDelaySocketMs
                val targetDelay = vkDelayTargetMs

                when (vkKickMethod) {
                    "rotary" -> {
                        for (tIdx in ordered.indices) {
                            if (destroyed.get() || cancelVoteKick.get() || voteKickRunId.get() != myRunId) break
                            val target = ordered[tIdx]
                            val acc = activeReady[rotaryIdx % activeReady.size]
                            rotaryIdx++
                            if (acc.username.equals(target, true)) continue
                            val ok = sendKickCommand(acc, roomId, target, "kicked by migsockteam", true)
                            vkSent++
                            localSent++
                            if (ok) vkSucceeded++ else vkFailed++
                            if (targetDelay > 0.0 && tIdx < ordered.size - 1) sleepPreciseMs(targetDelay)
                            if (sockDelay > 0.0) sleepPreciseMs(sockDelay)
                        }
                    }
                    "wave" -> {
                        val chunks = ordered.chunked(10)
                        for (chunk in chunks) {
                            if (destroyed.get() || cancelVoteKick.get() || voteKickRunId.get() != myRunId) break
                            for ((sIdx, acc) in activeReady.withIndex()) {
                                if (destroyed.get() || cancelVoteKick.get() || voteKickRunId.get() != myRunId) break
                                for ((tIdx, target) in chunk.withIndex()) {
                                    if (acc.username.equals(target, true)) continue
                                    val ok = sendKickCommand(acc, roomId, target, "kicked by migsockteam", true)
                                    vkSent++
                                    localSent++
                                    if (ok) vkSucceeded++ else vkFailed++
                                    if (targetDelay > 0.0 && tIdx < chunk.size - 1) sleepPreciseMs(targetDelay)
                                }
                                if (sockDelay > 0.0 && sIdx < activeReady.size - 1) sleepPreciseMs(sockDelay)
                            }
                        }
                    }
                    else -> {
                        for ((tIdx, target) in ordered.withIndex()) {
                            if (destroyed.get() || cancelVoteKick.get() || voteKickRunId.get() != myRunId) break
                            for ((sIdx, acc) in activeReady.withIndex()) {
                                if (destroyed.get() || cancelVoteKick.get() || voteKickRunId.get() != myRunId) break
                                if (acc.username.equals(target, true)) continue
                                val ok = sendKickCommand(acc, roomId, target, "kicked by migsockteam", true)
                                vkSent++
                                localSent++
                                if (ok) vkSucceeded++ else vkFailed++
                                if (sockDelay > 0.0 && sIdx < activeReady.size - 1) sleepPreciseMs(sockDelay)
                            }
                            if (targetDelay > 0.0 && tIdx < ordered.size - 1) sleepPreciseMs(targetDelay)
                        }
                    }
                }

                if (vkDelayMs > 0L && !cancelVoteKick.get() && voteKickRunId.get() == myRunId) sleepQuiet(vkDelayMs)
                loop++
            }
        } finally {
            if (voteKickRunId.get() == myRunId) {
                vkRunning = false
                if (cancelVoteKick.get()) vkLastResult = "Dihentikan oleh pengguna."
                emitNow()
            }
        }
        return localSent
    }

    fun runVoteKick(overridePatch: JSONObject?): JSONObject {
        if (vkRunning) throw IllegalStateException("Proses KICK ALL masih berjalan.")
        if (overridePatch != null) updateVoteKickConfig(overridePatch)
        val roomId = resolveCanonicalRoom(vkRoomId)
        if (roomId.isEmpty()) throw IllegalArgumentException("Nama ROOM wajib diisi.")
        val ready = getSortedReadyAccounts()
        if (ready.isEmpty()) throw IllegalStateException("Socket Ready: 0. Login dan pastikan koneksi UDP berhasil.")

        val eligibleInitial = collectEligibleKickTargets(roomId)
        if (eligibleInitial.isEmpty()) {
            throw IllegalStateException("Daftar TARGET kosong (tap user di daftar USER atau aktifkan Suicide).")
        }
        val rawInitial = eligibleInitial.filter { it.lowercase(Locale.US) !in kickedTargets }
        if (rawInitial.isEmpty()) {
            throw IllegalStateException("Semua target yang dipilih sudah ditandai KICKED.")
        }

        val myRunId = voteKickRunId.incrementAndGet()
        cancelVoteKick.set(false)
        vkRunning = true
        vkSent = 0
        vkSucceeded = 0
        vkFailed = 0
        vkCurrentLoop = 1
        vkTotalLoops = if (vkAutoKickLoop) 0 else vkLoopCount
        vkStartedAt = nowIso()
        vkLastResult = "Menjalankan ${vkKickMethod.uppercase(Locale.US)} OP_KICK..."
        emitNow()

        workerExecutor.execute {
            try {
                executeVoteKickInternal(roomId, myRunId, skipWhenEmpty = false)
            } catch (err: Throwable) {
                if (voteKickRunId.get() == myRunId) {
                    vkLastResult = err.message ?: "VoteKick gagal."
                    vkRunning = false
                    emitNow()
                }
            }
        }
        return JSONObject().put("started", true).put("sent", vkSent)
    }

    private fun abortAutoLoopInternal(updateStatus: Boolean) {
        cancelAutoLoop.set(true)
        autoLoopRunId.incrementAndGet()
        if (autoLoopRunning) {
            autoLoopRunning = false
            if (updateStatus) {
                autoLoopStatusText = "Dihentikan ($autoLoopCycle siklus · $autoLoopTotalSent kick)"
            }
        }
        try { autoLoopWorkerThread?.interrupt() } catch (_: Throwable) {}
    }

    fun stopVoteKick() {
        cancelVoteKick.set(true)
        voteKickRunId.incrementAndGet()
        vkRunning = false
        vkLastResult = "Dihentikan oleh pengguna."
        if (autoLoopRunning) {
            abortAutoLoopInternal(updateStatus = true)
        }
        emitNow()
    }

    fun startAutoLoop(body: JSONObject?): JSONObject {
        if (autoLoopRunning) throw IllegalStateException("AUTOLOOP masih berjalan.")
        body?.optJSONObject("config")?.let { updateVoteKickConfig(it) }
        val rawRoomId = vkRoomId.trim()
        if (rawRoomId.isEmpty()) throw IllegalArgumentException("Nama ROOM wajib diisi.")
        if (getSortedReadyAccounts().isEmpty()) {
            throw IllegalStateException("Socket Ready: 0. Login dan pastikan koneksi UDP berhasil.")
        }
        val intervalMs = if (body != null && body.has("intervalMs") && !body.isNull("intervalMs")) {
            body.optLong("intervalMs", 1000L).coerceIn(0L, 600_000L)
        } else 1000L
        val maxCycles = if (body != null && body.has("maxCycles") && !body.isNull("maxCycles")) {
            body.optInt("maxCycles", 0).coerceIn(0, 10_000)
        } else 0

        val myRunId = autoLoopRunId.incrementAndGet()
        cancelAutoLoop.set(false)
        autoLoopRunning = true
        autoLoopIntervalMs = intervalMs
        autoLoopMaxCycles = maxCycles
        autoLoopCycle = 0
        autoLoopTotalSent = 0
        autoLoopStatusText = "Memulai..."
        emitNow()

        workerExecutor.execute {
            val currentThread = Thread.currentThread()
            autoLoopWorkerThread = currentThread
            try {
                executeAutoLoop(myRunId, intervalMs, maxCycles)
            } finally {
                if (autoLoopWorkerThread === currentThread) autoLoopWorkerThread = null
                Thread.interrupted()
                if (autoLoopRunId.get() == myRunId) {
                    autoLoopRunning = false
                    emitNow()
                }
            }
        }
        return buildAutoLoopJson()
    }

    fun stopAutoLoop(): JSONObject {
        abortAutoLoopInternal(updateStatus = true)
        if (vkRunning) {
            cancelVoteKick.set(true)
            voteKickRunId.incrementAndGet()
            vkRunning = false
            vkLastResult = "Dihentikan oleh AUTOLOOP."
        }
        emitNow()
        return buildAutoLoopJson()
    }

    private fun executeAutoLoop(myRunId: Long, intervalMs: Long, maxCycles: Int) {
        fun isCancelled(): Boolean = destroyed.get() || cancelAutoLoop.get() || autoLoopRunId.get() != myRunId
        var cycle = 0
        while (!isCancelled()) {
            if (vkRunning) {
                try { Thread.sleep(50L) } catch (_: InterruptedException) { break }
                continue
            }
            if (isCancelled()) break
            val rawRoomId = vkRoomId.trim()
            if (rawRoomId.isEmpty()) {
                autoLoopStatusText = "Dihentikan: ROOM kosong."
                break
            }
            val roomId = resolveCanonicalRoom(rawRoomId)
            if (getSortedReadyAccounts().isEmpty()) {
                autoLoopStatusText = "Dihentikan: tidak ada socket ready."
                break
            }

            cycle++
            autoLoopCycle = cycle
            autoLoopStatusText = if (maxCycles > 0) {
                "Siklus $cycle/$maxCycles berjalan..."
            } else {
                "Siklus #$cycle berjalan..."
            }
            scheduleEmit(25L)

            var sent = 0
            try {
                val vkId = voteKickRunId.incrementAndGet()
                cancelVoteKick.set(false)
                vkRunning = true
                vkSent = 0
                vkSucceeded = 0
                vkFailed = 0
                vkCurrentLoop = 1
                vkTotalLoops = if (vkAutoKickLoop) 0 else vkLoopCount
                vkStartedAt = nowIso()
                vkLastResult = "Menjalankan ${vkKickMethod.uppercase(Locale.US)} OP_KICK..."
                emitNow()
                sent = executeVoteKickInternal(roomId, vkId, skipWhenEmpty = true)
                autoLoopTotalSent += sent
            } catch (err: Throwable) {
                autoLoopStatusText = "Error: ${err.message ?: "AutoLoop gagal."}"
                break
            }

            if (isCancelled()) break
            if (maxCycles > 0 && cycle >= maxCycles) {
                autoLoopStatusText = "Selesai $cycle siklus ($autoLoopTotalSent kick)"
                break
            }
            val waitMs = if (sent == 0) max(intervalMs, 500L) else intervalMs
            autoLoopStatusText = when {
                sent == 0 -> "Menunggu target aktif... ($autoLoopTotalSent kick)"
                maxCycles > 0 -> "Siklus $cycle/$maxCycles · jeda ${waitMs}ms"
                else -> "Siklus #$cycle · $autoLoopTotalSent kick"
            }
            scheduleEmit(25L)
            if (waitMs > 0L) {
                val end = System.currentTimeMillis() + waitMs
                while (!isCancelled()) {
                    val left = end - System.currentTimeMillis()
                    if (left <= 0L) break
                    try { Thread.sleep(min(left, 30L)) } catch (_: InterruptedException) { break }
                }
            } else {
                try { Thread.sleep(1L) } catch (_: InterruptedException) { break }
            }
        }
    }

    fun runSuicideVote(rawRoomId: String?, countOverride: Int?): JSONObject {
        val roomId = resolveCanonicalRoom((rawRoomId ?: vkRoomId).trim())
        if (roomId.isEmpty()) throw IllegalArgumentException("Nama ROOM wajib diisi.")
        val roomKey = roomId.lowercase(Locale.US)
        val inRoom = getSortedReadyAccounts().filter { findMatchingJoinedRoom(it, roomId) != null }
            .ifEmpty { getSortedReadyAccounts() }
        if (inRoom.size < 2) {
            throw IllegalStateException("Butuh minimal 2 socket ready di dalam room untuk Suicide.")
        }
        val desiredCount = (countOverride ?: vkSuicideCount).coerceIn(1, 10)
        val used = autoSuicidedByRoom.getOrPut(roomKey) { ConcurrentHashMap.newKeySet() }
        val detected = suicideTargetByRoom[roomKey]
        val targets = mutableListOf<String>()
        if (!detected.isNullOrBlank() && used.size < desiredCount && detected.lowercase(Locale.US) !in used) {
            targets.add(detected)
        }
        if (targets.isEmpty()) {
            throw IllegalStateException("Belum ada target squad sendiri yang sedang di-vote kick oleh lawan.")
        }
        var sent = 0
        for (target in targets) {
            val tl = target.lowercase(Locale.US)
            val votedSet = suicideVotedByKey.getOrPut("$roomKey|$tl") { ConcurrentHashMap.newKeySet() }
            for (acc in inRoom) {
                if (acc.username.equals(target, true) || votedSet.contains(acc.id)) continue
                if (sendKickCommand(acc, roomId, target, "kicked by migsockteam", true)) {
                    votedSet.add(acc.id)
                    sent++
                }
            }
            if (sent > 0) used.add(tl)
        }
        emitNow()
        val arr = JSONArray()
        targets.forEach { arr.put(it) }
        return JSONObject().put("sent", sent).put("targets", arr).put("accounts", inRoom.size)
    }

    // ==================== FLOOD ====================

    fun startFlood(
        rawRoomId: String,
        rawMode: String,
        messages: List<String>,
        delayMs: Long?,
        delayFloodOverride: Long?,
        delayFastrollOverride: Long?,
        delayRollfloodOverride: Long?
    ): JSONObject {
        if (floodRunning) {
            throw IllegalStateException("${(floodMode ?: "FLOOD").uppercase(Locale.US)} masih aktif. Tekan STOP terlebih dahulu.")
        }
        val roomId = rawRoomId.trim()
        if (roomId.isEmpty()) throw IllegalArgumentException("Nama Room wajib diisi.")
        val mode = when (rawMode.lowercase(Locale.US)) {
            "rollflood" -> "rollflood"
            "fastroll" -> "fastroll"
            else -> "flood"
        }
        val cleanMsgs = messages.map { it.trim() }.filter { it.isNotEmpty() }
        if (mode != "fastroll" && cleanMsgs.isEmpty()) {
            throw IllegalArgumentException("Isi minimal 1 textbox pesan terlebih dahulu.")
        }
        val initialReady = getSortedReadyAccounts()
        if (initialReady.isEmpty()) {
            throw IllegalStateException("Socket Ready: 0. Login akun di SETTING terlebih dahulu.")
        }

        val dFlood = ((delayFloodOverride ?: if (mode == "flood") delayMs else null) ?: 2L).coerceIn(0L, 600_000L)
        val dFast = ((delayFastrollOverride ?: if (mode == "fastroll") delayMs else null) ?: 50L).coerceIn(0L, 600_000L)
        val dRoll = ((delayRollfloodOverride ?: if (mode == "rollflood") delayMs else null) ?: 75L).coerceIn(0L, 600_000L)

        val myRunId = floodRunId.incrementAndGet()
        cancelFlood.set(false)
        floodRunning = true
        floodMode = mode
        floodRoomId = roomId
        floodDelayFloodMs = dFlood
        floodDelayFastrollMs = dFast
        floodDelayRollfloodMs = dRoll
        floodSentCount = 0
        floodFailedCount = 0
        floodCurrentLoop = 1
        floodCurrentLineIndex = 0
        floodStatusText = "Menjalankan ${mode.uppercase(Locale.US)} di $roomId (${initialReady.size} socket)..."
        floodStartedAt = nowIso()
        emitNow()

        workerExecutor.execute {
            if (isFloodCancelled(myRunId)) return@execute
            val currentThread = Thread.currentThread()
            floodWorkerThread = currentThread
            try {
                if (mode == "flood") {
                    for ((idx, acc) in initialReady.withIndex()) {
                        if (isFloodCancelled(myRunId)) return@execute
                        joinRoomInternal(acc, roomId, 0L, true, myRunId)
                        if (initialReady.size > 10 && idx >= 9) {
                            sleepInterruptibleFlood(40L, myRunId)
                        }
                    }
                }
                var sockIdx = 0
                var loopCount = 1
                while (!isFloodCancelled(myRunId)) {
                    val ready = getSortedReadyAccounts()
                    if (ready.isEmpty()) {
                        if (!isFloodCancelled(myRunId)) {
                            floodStatusText = "${mode.uppercase(Locale.US)} berhenti: tidak ada socket UDP yang siap."
                        }
                        break
                    }
                    if (sockIdx >= ready.size) sockIdx = 0
                    val acc = ready[sockIdx]
                    floodCurrentLoop = loopCount

                    when (mode) {
                        "flood" -> {
                            val rIdx = Random.nextInt(cleanMsgs.size)
                            floodCurrentLineIndex = rIdx
                            if (isFloodCancelled(myRunId)) break
                            try {
                                val res = sendRoomMessage(acc.id, roomId, cleanMsgs[rIdx], true)
                                if (!isFloodCancelled(myRunId)) {
                                    floodSentCount += res.optInt("sentCount", 0)
                                }
                            } catch (_: Throwable) {
                                if (!isFloodCancelled(myRunId)) floodFailedCount++
                            }
                            if (isFloodCancelled(myRunId)) break
                            sockIdx++
                            if (sockIdx >= ready.size) {
                                sockIdx = 0
                                loopCount++
                            }
                            floodStatusText = "FLOOD aktif • Loop #$loopCount • ${acc.username} kirim acak • $floodSentCount terkirim"
                            scheduleEmit(100L)
                            sleepInterruptibleFlood(if (dFlood > 0) dFlood else 2L, myRunId)
                        }
                        "fastroll" -> {
                            val socketOrderNum = sockIdx + 1
                            if (!isFloodCancelled(myRunId)) {
                                floodStatusText = "FASTROLL aktif • Loop #$loopCount • Soket $socketOrderNum (${acc.username}) enter room..."
                                scheduleEmit(100L)
                            }
                            try {
                                joinRoomInternal(acc, roomId, 1500L, true, myRunId)
                                if (!isFloodCancelled(myRunId)) {
                                    leaveRoom(roomId, acc.id, true)
                                    floodSentCount++
                                }
                            } catch (_: Throwable) {
                                if (!isFloodCancelled(myRunId)) floodFailedCount++
                            }
                            if (isFloodCancelled(myRunId)) break
                            floodStatusText = "FASTROLL aktif • Loop #$loopCount • Soket $socketOrderNum (${acc.username}) enter & leave • Delay ${dFast}ms"
                            scheduleEmit(100L)
                            sleepInterruptibleFlood(if (dFast > 0) dFast else 2L, myRunId)
                            if (isFloodCancelled(myRunId)) break
                            sockIdx++
                            if (sockIdx >= ready.size) {
                                sockIdx = 0
                                loopCount++
                            }
                        }
                        else -> {
                            val socketOrderNum = sockIdx + 1
                            var entered = false
                            if (!isFloodCancelled(myRunId)) {
                                floodStatusText = "ROLLFLOOD aktif • Loop #$loopCount • Soket $socketOrderNum (${acc.username}) enter room..."
                                scheduleEmit(100L)
                            }
                            try {
                                val joinOk = joinRoomInternal(acc, roomId, 2000L, true, myRunId)
                                entered = joinOk || !isFloodCancelled(myRunId)
                            } catch (_: Throwable) {
                                if (!isFloodCancelled(myRunId)) floodFailedCount++
                            }
                            if (isFloodCancelled(myRunId)) {
                                if (entered) {
                                    try { leaveRoom(roomId, acc.id, true) } catch (_: Throwable) {}
                                }
                                break
                            }
                            if (entered && dRoll > 0L) {
                                floodStatusText = "ROLLFLOOD aktif • Loop #$loopCount • Soket $socketOrderNum (${acc.username}) jeda ${dRoll}ms..."
                                scheduleEmit(100L)
                                sleepInterruptibleFlood(dRoll, myRunId)
                            }
                            if (isFloodCancelled(myRunId)) {
                                if (entered) {
                                    try { leaveRoom(roomId, acc.id, true) } catch (_: Throwable) {}
                                }
                                break
                            }
                            if (entered) {
                                val rIdx = Random.nextInt(cleanMsgs.size)
                                floodCurrentLineIndex = rIdx
                                try {
                                    val res = sendRoomMessage(acc.id, roomId, cleanMsgs[rIdx], true)
                                    if (!isFloodCancelled(myRunId)) {
                                        floodSentCount += res.optInt("sentCount", 0)
                                    }
                                } catch (_: Throwable) {
                                    if (!isFloodCancelled(myRunId)) floodFailedCount++
                                }
                                sleepInterruptibleFlood(15L, myRunId)
                                try { leaveRoom(roomId, acc.id, true) } catch (_: Throwable) {}
                            }
                            if (isFloodCancelled(myRunId)) break
                            floodStatusText = "ROLLFLOOD aktif • Loop #$loopCount • Soket $socketOrderNum (${acc.username}) send acak & leave • $floodSentCount terkirim"
                            scheduleEmit(100L)
                            sleepInterruptibleFlood(10L, myRunId)
                            if (isFloodCancelled(myRunId)) break
                            sockIdx++
                            if (sockIdx >= ready.size) {
                                sockIdx = 0
                                loopCount++
                            }
                        }
                    }
                }
            } finally {
                if (floodWorkerThread === currentThread) {
                    floodWorkerThread = null
                }
                Thread.interrupted()
                if (floodRunId.get() == myRunId) {
                    floodRunning = false
                    if (cancelFlood.get()) {
                        floodStatusText = "${mode.uppercase(Locale.US)} dihentikan ($floodSentCount terkirim)."
                    }
                    emitNow()
                }
            }
        }
        return buildFloodJson()
    }

    private fun isFloodCancelled(runId: Long): Boolean {
        return destroyed.get() || cancelFlood.get() || floodRunId.get() != runId
    }

    private fun sleepInterruptibleFlood(ms: Long, runId: Long) {
        val end = System.currentTimeMillis() + ms
        while (!isFloodCancelled(runId)) {
            val left = end - System.currentTimeMillis()
            if (left <= 0L) break
            try {
                Thread.sleep(min(left, 25L))
            } catch (_: InterruptedException) {
                break
            }
        }
    }

    private fun abortPendingFloodRuns() {
        floodRunId.incrementAndGet()
        cancelFlood.set(true)
        floodRunning = false
        val callbacks = floodAbortCallbacks.toList()
        floodAbortCallbacks.clear()
        for (cb in callbacks) {
            try { cb() } catch (_: Throwable) {}
        }
        for (acc in accounts.values) {
            if (acc.pendingJoinCallback != null || acc.pendingJoinTimer != null) {
                cancelAccountPendingJoin(acc, false)
            }
        }
        try { floodWorkerThread?.interrupt() } catch (_: Throwable) {}
    }

    private fun leaveFloodRoomAllSockets(roomId: String) {
        val cleanRoom = roomId.trim()
        if (cleanRoom.isEmpty()) return
        val canonicalRoom = resolveCanonicalRoom(cleanRoom)
        val cooldownUntil = System.currentTimeMillis() + 5000L
        val relevant = accounts.values.filter { acc ->
            acc.phase == "ready" ||
                acc.joinedRooms.any { roomsLooselyMatch(it, cleanRoom) || roomsLooselyMatch(it, canonicalRoom) } ||
                acc.desiredRooms.any { roomsLooselyMatch(it, cleanRoom) || roomsLooselyMatch(it, canonicalRoom) } ||
                acc.pendingJoinRoom?.let { roomsLooselyMatch(it, cleanRoom) || roomsLooselyMatch(it, canonicalRoom) } == true
        }.sortedWith(
            compareBy({ it.slotIndex ?: Int.MAX_VALUE }, { it.username.lowercase(Locale.US) })
        )

        val staggerMs = if (relevant.size > 1) 75L else 0L
        for ((idx, acc) in relevant.withIndex()) {
            acc.leaveDelayTimer?.cancel(false)
            acc.leaveDelayTimer = null
            val myGen = acc.joinGeneration.incrementAndGet()
            val delayMs = idx * staggerMs
            if (delayMs > 0L && acc.phase == "ready" && acc.udpSocket != null && acc.udpSessionId != 0L && acc.sessionKey != null) {
                cancelAccountPendingJoin(acc, false)
                acc.joinedRooms.removeIf { roomsLooselyMatch(it, cleanRoom) || roomsLooselyMatch(it, canonicalRoom) }
                acc.desiredRooms.removeIf { roomsLooselyMatch(it, cleanRoom) || roomsLooselyMatch(it, canonicalRoom) }
                val currentActive = acc.activeRoom
                if (currentActive != null && (roomsLooselyMatch(currentActive, cleanRoom) || roomsLooselyMatch(currentActive, canonicalRoom))) {
                    acc.activeRoom = acc.joinedRooms.firstOrNull()
                    acc.cachedRoutingToken = null
                }
                acc.leftCooldownUntilByRoom[cleanRoom.lowercase(Locale.US)] = cooldownUntil
                if (canonicalRoom.isNotEmpty()) {
                    acc.leftCooldownUntilByRoom[canonicalRoom.lowercase(Locale.US)] = cooldownUntil
                }
                try {
                    acc.leaveDelayTimer = scheduler.schedule(Runnable {
                        acc.leaveDelayTimer = null
                        if (destroyed.get() || acc.joinGeneration.get() != myGen) return@Runnable
                        try { leaveRoom(cleanRoom, acc.id, true) } catch (_: Throwable) {}
                    }, delayMs, TimeUnit.MILLISECONDS)
                } catch (_: Throwable) {
                    try { leaveRoom(cleanRoom, acc.id, true) } catch (_: Throwable) {}
                }
            } else {
                cancelAccountPendingJoin(acc, false)
                try { leaveRoom(cleanRoom, acc.id, true) } catch (_: Throwable) {}
            }
        }
    }

    fun stopFlood(): JSONObject {
        val wasRunning = floodRunning
        val label = floodMode?.uppercase(Locale.US) ?: "FLOOD"
        val targetRoomId = floodRoomId.trim().ifEmpty { vkRoomId.trim() }
        abortPendingFloodRuns()
        if (targetRoomId.isNotEmpty()) {
            leaveFloodRoomAllSockets(targetRoomId)
        }
        if (wasRunning) {
            floodStatusText = if (targetRoomId.isNotEmpty()) {
                "$label dihentikan • semua socket leave $targetRoomId ($floodSentCount terkirim)."
            } else {
                "$label dihentikan ($floodSentCount terkirim)."
            }
        } else if (floodSentCount > 0 || targetRoomId.isNotEmpty()) {
            floodStatusText = if (targetRoomId.isNotEmpty()) {
                "Flood berhenti • semua socket leave $targetRoomId."
            } else {
                "Flood berhenti ($floodSentCount terkirim)."
            }
        }
        emitNow()
        return buildFloodJson()
    }

    // ==================== GUARD ====================

    fun loginGuard(username: String, password: String): JSONObject {
        val clean = username.trim()
        if (clean.isEmpty() || password.isEmpty()) throw IllegalArgumentException("Username dan password Guard wajib diisi.")
        guardAccount?.let { closeUdpSocketOnly(it) }
        val acc = InternalAccount("guard", null, clean, password, false)
        guardAccount = acc
        acc.phase = "rest_logging_in"
        emitNow()
        try {
            val res = restLoginCall(clean, password, false)
            acc.username = res.username
            acc.userId = res.username
            acc.token = res.token
            acc.tokenType = res.tokenType
            acc.refreshToken = res.refreshToken
            acc.tokenExpiresAtMs = System.currentTimeMillis() + res.expiresIn * 1000L
            acc.loginCookies.putAll(res.cookies)
            acc.loginHeaders.putAll(res.headers)
            scheduleTokenRefresh(acc, res.expiresIn)
            startUdpHandshake(acc, 0)
            emitNow()
            return buildGuardJson()
        } catch (err: Throwable) {
            acc.phase = "error"
            acc.lastError = err.message ?: "Login guard gagal."
            emitNow()
            throw err
        }
    }

    fun logoutGuard(): JSONObject {
        guardAccount?.let {
            it.manualDisconnect = true
            it.autoReconnect = false
            closeUdpSocketOnly(it)
            it.refreshTimer?.cancel(false)
        }
        guardAccount = null
        guardRoomUsers = emptyList()
        emitNow()
        return buildGuardJson()
    }

    fun enterGuardRoom(rawRoomId: String): JSONObject {
        val acc = guardAccount ?: throw IllegalStateException("Guard belum login.")
        val roomId = rawRoomId.trim()
        if (roomId.isEmpty()) throw IllegalArgumentException("Nama room guard wajib diisi.")
        guardRoomId = roomId
        joinRoomInternal(acc, roomId, 3000L)
        emitNow()
        return buildGuardJson()
    }

    fun leaveGuardRoom(rawRoomId: String?): JSONObject {
        val acc = guardAccount ?: throw IllegalStateException("Guard belum login.")
        val roomId = (rawRoomId ?: guardRoomId).trim()
        if (roomId.isNotEmpty()) {
            acc.desiredRooms.removeIf { roomsLooselyMatch(it, roomId) }
            acc.joinedRooms.removeIf { roomsLooselyMatch(it, roomId) }
            acc.activeRoom = acc.joinedRooms.firstOrNull()
            sendAuthenticatedFrame(acc, MigPyProtocol.OP_LEAVE, 21, MigPyProtocol.encodeRoomRefBody(roomId), true, roomId, "OP_LEAVE")
        }
        emitNow()
        return buildGuardJson()
    }

    fun fetchGuardRoomUsers(rawRoomId: String?): JSONObject {
        val roomId = (rawRoomId ?: guardRoomId).trim()
        val details = fetchRoomUsers(roomId)
        val arr = details.optJSONArray("users") ?: JSONArray()
        val list = mutableListOf<JSONObject>()
        for (i in 0 until arr.length()) arr.optJSONObject(i)?.let { list.add(it) }
        guardRoomUsers = list
        emitNow()
        return buildGuardJson()
    }

    fun updateGuardLists(patch: JSONObject): JSONObject {
        if (patch.has("roomId")) guardRoomId = patch.optString("roomId", "").trim()
        if (patch.has("kickDelayMs")) guardKickDelayMs = patch.optLong("kickDelayMs", guardKickDelayMs).coerceIn(0L, 10_000L)
        if (patch.has("targets")) guardTargets = jsonStringArrayToList(patch.optJSONArray("targets"))
        if (patch.has("filters")) guardFilters = jsonStringArrayToList(patch.optJSONArray("filters"))
        if (patch.has("autoKickOnEnter")) guardAutoKickOnEnter = patch.optBoolean("autoKickOnEnter", guardAutoKickOnEnter)
        emitNow()
        return buildGuardJson()
    }

    private fun sendGuardKick(roomId: String, target: String) {
        val acc = guardAccount ?: return
        if (acc.phase != "ready") return
        sendKickCommand(acc, roomId, target, "kicked by migsockteam", false)
    }

    fun kickGuardTargets(rawRoomId: String?): JSONObject {
        val acc = guardAccount ?: throw IllegalStateException("Guard belum login.")
        val roomId = (rawRoomId ?: guardRoomId).trim()
        if (roomId.isEmpty()) throw IllegalArgumentException("Nama room guard wajib diisi.")
        if (acc.phase != "ready") throw IllegalStateException("Guard belum ready.")
        val list = guardTargets.toList()
        for ((idx, target) in list.withIndex()) {
            sendKickCommand(acc, roomId, target, "kicked by migsockteam", false)
            if (guardKickDelayMs > 0L && idx < list.size - 1) sleepQuiet(guardKickDelayMs)
        }
        emitNow()
        return buildGuardJson()
    }

    fun startGuardBanBatch(action: String, rawRoomId: String?, usernames: List<String>, delayMs: Long?): JSONObject {
        val acc = guardAccount ?: throw IllegalStateException("Guard belum login.")
        val roomId = (rawRoomId ?: guardRoomId).trim()
        if (roomId.isEmpty()) throw IllegalArgumentException("Nama room guard wajib diisi.")
        val cleanList = usernames.map { it.trim() }.filter { it.isNotEmpty() }
        if (cleanList.isEmpty()) throw IllegalArgumentException("Daftar username kosong.")
        val myRunId = guardBanRunId.incrementAndGet()
        cancelGuardBan.set(false)
        guardBanRunning = true
        guardBanAction = if (action == "unban") "unban" else "ban"
        guardBanRoomId = roomId
        guardBanTotal = cleanList.size
        guardBanSent = 0
        guardBanFailed = 0
        guardBanCurrentTarget = null
        guardBanStatusText = "Menjalankan ${guardBanAction?.uppercase(Locale.US)}..."
        emitNow()

        val waitMs = (delayMs ?: 250L).coerceIn(20L, 5000L)
        workerExecutor.execute {
            try {
                for (u in cleanList) {
                    if (destroyed.get() || cancelGuardBan.get() || guardBanRunId.get() != myRunId) break
                    guardBanCurrentTarget = u
                    val cmd = if (guardBanAction == "unban") "unban" else "ban"
                    val ok = sendSlashCommandInternal(acc, roomId, cmd, u, u)
                    if (ok) guardBanSent++ else guardBanFailed++
                    guardBanStatusText = "${cmd.uppercase(Locale.US)} $u ($guardBanSent/$guardBanTotal)"
                    scheduleEmit(100L)
                    sleepQuiet(waitMs)
                }
            } finally {
                if (guardBanRunId.get() == myRunId) {
                    guardBanRunning = false
                    guardBanCurrentTarget = null
                    guardBanStatusText = if (cancelGuardBan.get()) "Dihentikan." else "Selesai ($guardBanSent/$guardBanTotal)."
                    emitNow()
                }
            }
        }
        return buildGuardJson()
    }

    fun stopGuardBanBatch(): JSONObject {
        cancelGuardBan.set(true)
        guardBanRunId.incrementAndGet()
        guardBanRunning = false
        guardBanStatusText = "Dihentikan."
        emitNow()
        return buildGuardJson()
    }

    // ==================== BANK & FLAT ====================

    fun loginBank(username: String, password: String): JSONObject {
        val clean = username.trim()
        if (clean.isEmpty() || password.isEmpty()) throw IllegalArgumentException("Username dan password Bank wajib diisi.")
        bankLastError = null
        try {
            val res = restLoginCall(clean, password, false)
            bankLoggedIn = true
            bankUsername = res.username
            bankPassword = password
            bankToken = res.token
            bankTokenType = res.tokenType
            bankRefreshToken = res.refreshToken
            bankBalance = res.balance
            bankCookies.clear(); bankCookies.putAll(res.cookies)
            bankHeaders.clear(); bankHeaders.putAll(res.headers)
            emitNow()
            return buildBankJson()
        } catch (err: Throwable) {
            bankLoggedIn = false
            bankLastError = err.message ?: "Login Bank gagal."
            emitNow()
            throw err
        }
    }

    fun logoutBank(): JSONObject {
        bankLoggedIn = false
        bankUsername = ""
        bankPassword = ""
        bankToken = null
        bankTokenType = "Bearer"
        bankRefreshToken = null
        bankBalance = 0.0
        bankLastError = null
        bankCookies.clear()
        bankHeaders.clear()
        flatRunning = false
        flatStatusText = "Bank belum login."
        flatTotalCount = 0
        flatProcessedCount = 0
        flatSentCount = 0
        flatSuccessCount = 0
        flatFailCount = 0
        flatRows = emptyList()
        emitNow()
        return buildBankJson()
    }

    private data class TransferResult(
        val ok: Boolean,
        val balanceAfter: Double? = null,
        val error: String? = null
    )

    private fun isFatalTransferAttemptError(msg: String): Boolean {
        if (msg.isBlank()) return false
        val lower = msg.lowercase(Locale.US)
        if (lower.contains("too many failed") ||
            lower.contains("failed attempts") ||
            lower.contains("try again later") ||
            lower.contains("locked") ||
            lower.contains("lockout")
        ) {
            return true
        }
        return lower.contains("pin") && (
            lower.contains("invalid") ||
                lower.contains("wrong") ||
                lower.contains("salah") ||
                lower.contains("incorrect") ||
                lower.contains("mismatch") ||
                lower.contains("required")
            )
    }

    private fun performTransfer(
        token: String,
        tokenType: String,
        cookies: Map<String, String>,
        headers: Map<String, String>,
        senderLabel: String,
        toUsername: String,
        amount: Double,
        pin: String,
        isBank: Boolean = false
    ): TransferResult {
        val jwtSub = extractJwtSubject(token) ?: senderLabel.trim()
        val secToken = MigPyProtocol.computeTransferSecurityToken(jwtSub, token)
        val payload = JSONObject().apply {
            put("toUsername", toUsername)
            put("amount", amount)
            put("token", secToken)
            put("pin", pin)
        }.toString()
        val rb = Request.Builder().url("$restBaseUrl/v1/transfer").post(payload.toRequestBody(JSON_MEDIA))
        applyAuthHeaders(rb, token, tokenType, cookies, headers)
        rb.header("Content-Type", "application/json")
        return try {
            httpClient.newCall(rb.build()).execute().use { resp ->
                val raw = resp.body?.string().orEmpty()
                val body = try { JSONObject(raw) } catch (_: Throwable) { JSONObject() }
                val data = body.optJSONObject("data") ?: JSONObject()
                val ok = resp.isSuccessful && !body.has("error") && body.optBoolean("ok", true) && body.optBoolean("success", true)
                if (ok) {
                    val balAfter = extractExplicitBalance(data) ?: extractExplicitBalance(body)
                    if (isBank && balAfter != null) bankBalance = balAfter
                    TransferResult(true, balAfter, null)
                } else {
                    val msg = data.optString("message").ifBlank { body.optString("message").ifBlank { body.optString("error", "HTTP ${resp.code}") } }
                    TransferResult(false, null, msg)
                }
            }
        } catch (err: Throwable) {
            TransferResult(false, null, err.message ?: "Network error")
        }
    }

    fun setTransferPin(target: String, password: String, newPin: String) {
        val isBank = target == "bank"
        val acc = if (isBank) null else accounts[target]
        val token = (if (isBank) bankToken else acc?.token) ?: throw IllegalStateException("Akun belum login.")
        val payload = JSONObject().put("password", password).put("newPin", newPin).toString()
        val rb = Request.Builder().url("$restBaseUrl/v1/transfer/pin").post(payload.toRequestBody(JSON_MEDIA))
        applyAuthHeaders(rb, token, if (isBank) bankTokenType else acc?.tokenType ?: "Bearer", if (isBank) bankCookies else acc?.loginCookies ?: emptyMap(), if (isBank) bankHeaders else acc?.loginHeaders ?: emptyMap())
        rb.header("Content-Type", "application/json")
        httpClient.newCall(rb.build()).execute().use { resp ->
            if (!resp.isSuccessful) {
                val body = try { JSONObject(resp.body?.string().orEmpty()) } catch (_: Throwable) { JSONObject() }
                val msg = body.optJSONObject("data")?.optString("message")?.ifBlank { null } ?: body.optString("message", "Gagal update PIN (${resp.code})")
                throw IllegalStateException(msg)
            }
        }
    }

    fun setTransferPinAllMulti(password: String, newPin: String): JSONObject {
        val cleanPin = newPin.trim()
        if (cleanPin.isEmpty()) throw IllegalArgumentException("Masukkan PIN baru.")
        val list = accounts.values.filter { !it.token.isNullOrBlank() }
        if (list.isEmpty()) throw IllegalStateException("Belum ada akun multi yang login.")

        var succeeded = 0
        val failedArr = JSONArray()
        for ((idx, acc) in list.withIndex()) {
            try {
                val effectivePassword = if (password.isNotEmpty()) password else acc.password
                if (effectivePassword.isEmpty()) {
                    throw IllegalStateException("Password akun tidak tersedia.")
                }
                setTransferPin(acc.id, effectivePassword, cleanPin)
                succeeded++
            } catch (err: Throwable) {
                val errMsg = err.message ?: "Gagal set PIN transfer."
                failedArr.put(
                    JSONObject()
                        .put("username", acc.username.ifBlank { "akun-${idx + 1}" })
                        .put("error", errMsg)
                )
                if (isFatalTransferAttemptError(errMsg) || (password.isNotEmpty() && errMsg.contains("password", ignoreCase = true))) {
                    break
                }
            }
            if (idx < list.size - 1) sleepQuiet(80L)
        }
        return JSONObject()
            .put("total", list.size)
            .put("succeeded", succeeded)
            .put("failed", failedArr)
    }

    fun runFlatTransfer(pin: String, targetAmount: Double, slotUsernames: List<Pair<Int, String>>, bankUserOverride: String?, bankPassOverride: String?): JSONObject {
        if (flatRunning) throw IllegalStateException("Proses FLAT / Even Out masih berjalan.")
        val reqBankUser = bankUserOverride?.trim().orEmpty()
        val reqBankPass = bankPassOverride.orEmpty()

        if (reqBankUser.isNotEmpty() && reqBankPass.isNotEmpty() &&
            (!bankLoggedIn || bankToken.isNullOrBlank() || !bankUsername.equals(reqBankUser, true))
        ) {
            loginBank(reqBankUser, reqBankPass)
        } else if ((!bankLoggedIn || bankToken.isNullOrBlank()) && reqBankUser.isNotEmpty()) {
            val matchedAcc = accounts.values.firstOrNull { it.username.equals(reqBankUser, true) && !it.token.isNullOrBlank() }
            if (matchedAcc != null && !matchedAcc.token.isNullOrBlank()) {
                bankToken = matchedAcc.token
                bankTokenType = matchedAcc.tokenType
                bankRefreshToken = matchedAcc.refreshToken
                bankCookies.clear(); bankCookies.putAll(matchedAcc.loginCookies)
                bankHeaders.clear(); bankHeaders.putAll(matchedAcc.loginHeaders)
                bankPassword = matchedAcc.password
                bankLoggedIn = true
                bankUsername = matchedAcc.username
                bankBalance = matchedAcc.balance
                bankLastError = null
            }
        }

        if (!bankLoggedIn || bankToken.isNullOrBlank()) throw IllegalStateException("Login akun Bank terlebih dahulu.")
        val bTok = bankToken!!
        val cleanPin = pin.trim()
        if (cleanPin.isEmpty()) throw IllegalArgumentException("Masukkan PIN transfer Bank.")
        val targetInt = max(1, floor(targetAmount).toInt())

        val seenLower = HashSet<String>()
        val validSlots = slotUsernames.filter { (_, name) ->
            val clean = name.trim()
            clean.isNotEmpty() && seenLower.add(clean.lowercase(Locale.US))
        }
        if (validSlots.isEmpty()) throw IllegalArgumentException("Tidak ada username troop yang terisi.")

        val bankUserLower = bankUsername.trim().lowercase(Locale.US)
        val rows = validSlots.map { (slotIdx, name) ->
            val clean = name.trim()
            val acc = accounts.values.firstOrNull { it.username.equals(clean, true) }
            JSONObject()
                .put("slotIndex", slotIdx)
                .put("username", clean)
                .put("startBalance", acc?.balance ?: 0.0)
                .put("targetBalance", targetInt)
                .put("status", "pending")
        }

        flatRunning = true
        flatStatusText = "Menjalankan FLAT ke ${rows.size} akun troop (target $targetInt)..."
        flatTotalCount = rows.size
        flatProcessedCount = 0
        flatSentCount = 0
        flatSuccessCount = 0
        flatFailCount = 0
        flatRows = rows
        emitNow()

        try {
            var firstErr: String? = null
            for (i in rows.indices) {
                val row = rows[i]
                val u = row.optString("username")
                val startBal = row.optDouble("startBalance", 0.0)
                if (u.lowercase(Locale.US) == bankUserLower) {
                    row.put("status", "skipped").put("message", "Akun Bank")
                    flatProcessedCount++
                    flatSuccessCount++
                    emitNow()
                    continue
                }
                val delta = targetInt - startBal
                if (delta <= 0.0) {
                    row.put("status", "skipped").put("message", "Sudah >= $targetInt")
                    flatProcessedCount++
                    flatSuccessCount++
                    emitNow()
                    continue
                }

                flatSentCount++
                val res = performTransfer(bTok, bankTokenType, bankCookies, bankHeaders, bankUsername, u, delta, cleanPin, isBank = true)
                flatProcessedCount++
                if (res.ok) {
                    val deltaText = if (delta == floor(delta)) "${delta.toLong()}" else String.format(Locale.US, "%.2f", delta)
                    row.put("status", "success").put("message", "+$deltaText CR")
                    if (res.balanceAfter != null) {
                        bankBalance = res.balanceAfter
                    } else {
                        bankBalance = max(0.0, bankBalance - delta)
                    }
                    accounts.values.firstOrNull { it.username.equals(u, true) }?.let { it.balance = targetInt.toDouble() }
                    flatSuccessCount++
                } else {
                    val errMsg = res.error ?: "Transfer gagal"
                    if (firstErr == null) firstErr = errMsg
                    row.put("status", "error").put("message", errMsg)
                    flatFailCount++
                    if (isFatalTransferAttemptError(errMsg)) {
                        emitNow()
                        break
                    }
                }
                emitNow()
                if (i < rows.size - 1) sleepQuiet(120L)
            }
            flatStatusText = if (flatFailCount > 0 && firstErr != null) {
                "FLAT selesai: $flatSuccessCount berhasil, $flatFailCount gagal ($firstErr)."
            } else {
                "FLAT selesai: $flatSuccessCount berhasil, $flatFailCount gagal."
            }
            flatRunning = false
            return buildFlatRunJson()
        } finally {
            flatRunning = false
            emitNow()
        }
    }

    fun runEvenOutBalanceTroop(pin: String): JSONObject {
        if (flatRunning) throw IllegalStateException("Proses FLAT / Even Out masih berjalan.")
        val cleanPin = pin.trim()
        if (cleanPin.isEmpty()) throw IllegalArgumentException("Masukkan PIN TROOP terlebih dahulu.")
        val ready = accounts.values.filter { !it.token.isNullOrBlank() }
        if (ready.size < 2) throw IllegalStateException("Minimal 2 akun troop harus login untuk meratakan saldo.")

        val total = ready.sumOf { floor(it.balance).toLong() }
        val avg = (total / ready.size).toDouble()
        val avgInt = avg.toLong()
        val rows = ready.mapIndexed { idx, a ->
            JSONObject()
                .put("slotIndex", a.slotIndex ?: (idx + 1))
                .put("username", a.username)
                .put("startBalance", a.balance)
                .put("targetBalance", avgInt)
                .put("status", "pending")
        }

        flatRunning = true
        flatStatusText = "Meratakan saldo ${ready.size} troop ke target $avgInt..."
        flatTotalCount = rows.size
        flatProcessedCount = 0
        flatSentCount = 0
        flatSuccessCount = 0
        flatFailCount = 0
        flatRows = rows
        emitNow()

        try {
            class DonorEntry(val acc: InternalAccount, var excess: Int)
            class ReceiverEntry(val acc: InternalAccount, var need: Int)
            val donors = ready.filter { it.balance > avg }
                .map { DonorEntry(it, floor(it.balance - avg).toInt()) }
                .toMutableList()
            val receivers = ready.filter { it.balance < avg }
                .map { ReceiverEntry(it, floor(avg - it.balance).toInt()) }

            fun updateProcessed() {
                flatProcessedCount = rows.count { it.optString("status") != "pending" }
            }

            var firstErr: String? = null
            for (recv in receivers) {
                val rRow = rows.firstOrNull { it.optString("username") == recv.acc.username }
                var receivedSum = 0
                while (recv.need > 0 && donors.isNotEmpty()) {
                    val donor = donors[0]
                    val sendAmt = min(recv.need, donor.excess)
                    if (sendAmt <= 0) {
                        donors.removeAt(0)
                        continue
                    }
                    val dTok = donor.acc.token
                    if (dTok == null) {
                        donors.removeAt(0)
                        continue
                    }
                    flatSentCount++
                    val res = performTransfer(
                        dTok,
                        donor.acc.tokenType,
                        donor.acc.loginCookies,
                        donor.acc.loginHeaders,
                        donor.acc.username,
                        recv.acc.username,
                        sendAmt.toDouble(),
                        cleanPin
                    )
                    if (res.ok) {
                        if (res.balanceAfter != null) {
                            donor.acc.balance = res.balanceAfter
                            donor.excess = max(0, floor(res.balanceAfter - avg).toInt())
                        } else {
                            donor.acc.balance -= sendAmt
                            donor.excess -= sendAmt
                        }
                        recv.acc.balance += sendAmt
                        recv.need -= sendAmt
                        receivedSum += sendAmt
                        flatSuccessCount++
                        if (rRow != null) {
                            rRow.put("message", "+$receivedSum CR")
                            if (recv.need == 0) rRow.put("status", "success")
                        }
                        if (donor.excess <= 0) donors.removeAt(0)
                    } else {
                        flatFailCount++
                        val errMsg = res.error ?: "Transfer gagal"
                        if (firstErr == null) firstErr = errMsg
                        val dRow = rows.firstOrNull { it.optString("username") == donor.acc.username }
                        if (dRow != null && dRow.optString("status") == "pending") {
                            dRow.put("status", "error").put("message", errMsg)
                        }
                        rRow?.put("status", "error")?.put("message", errMsg)
                        donors.removeAt(0)
                        updateProcessed()
                        emitNow()
                        if (isFatalTransferAttemptError(errMsg)) break
                        continue
                    }
                    updateProcessed()
                    emitNow()
                    if (recv.need > 0 || donors.isNotEmpty()) sleepQuiet(120L)
                }
                if (rRow != null && rRow.optString("status") == "pending" && recv.need == 0) {
                    rRow.put("status", "success")
                    if (rRow.optString("message").isEmpty()) rRow.put("message", "Seimbang")
                    updateProcessed()
                    emitNow()
                }
                if (firstErr != null && isFatalTransferAttemptError(firstErr)) break
            }

            for (row in rows) {
                if (row.optString("status") == "pending") {
                    row.put("status", "success")
                    if (row.optString("message").isEmpty()) row.put("message", "Seimbang")
                }
            }
            flatProcessedCount = rows.size
            flatStatusText = if (flatFailCount > 0 && firstErr != null) {
                "Even Out selesai: $flatSuccessCount berhasil, $flatFailCount gagal ($firstErr)."
            } else {
                "Even Out selesai (target rata-rata $avgInt)."
            }
            flatRunning = false
            return buildFlatRunJson()
        } finally {
            flatRunning = false
            emitNow()
        }
    }

    // ==================== SNAPSHOT BUILDERS ====================

    private fun jsonStringArrayToList(arr: JSONArray?): List<String> {
        if (arr == null) return emptyList()
        val out = mutableListOf<String>()
        for (i in 0 until arr.length()) {
            val s = arr.optString(i, "").trim()
            if (s.isNotEmpty()) out.add(s)
        }
        return out
    }

    private fun listToJsonArray(list: List<String>): JSONArray {
        val arr = JSONArray()
        for (s in list) arr.put(s)
        return arr
    }

    private fun mapAccountState(acc: InternalAccount): JSONObject = JSONObject().apply {
        put("id", acc.id)
        put("slotIndex", acc.slotIndex ?: JSONObject.NULL)
        put("username", acc.username)
        put("invisible", acc.invisible)
        put("phase", acc.phase)
        put("hasToken", !acc.token.isNullOrBlank())
        put("hasRefreshToken", !acc.refreshToken.isNullOrBlank())
        put("tokenExpiresAtMs", acc.tokenExpiresAtMs ?: JSONObject.NULL)
        put("udpSessionId", if (acc.udpSessionId != 0L) acc.udpSessionId.toULong().toString() else JSONObject.NULL)
        put("joinedRooms", listToJsonArray(acc.joinedRooms.toList()))
        put("activeRoom", acc.activeRoom ?: JSONObject.NULL)
        put("balance", acc.balance)
        put("lastError", acc.lastError ?: JSONObject.NULL)
        put("lastErrorCode", acc.lastErrorCode ?: JSONObject.NULL)
        put("lastPingSentAt", acc.lastPingSentAt ?: JSONObject.NULL)
        put("lastPongAt", acc.lastPongAt ?: JSONObject.NULL)
        put("lastIncomingAtMs", acc.lastIncomingAtMs ?: JSONObject.NULL)
        put("latencyMs", acc.latencyMs ?: JSONObject.NULL)
        put("rttMinMs", acc.rttMinMs ?: JSONObject.NULL)
        put("rttAvgMs", acc.rttAvgMs ?: JSONObject.NULL)
        put("jitterMs", acc.jitterMs ?: JSONObject.NULL)
        put("clockSkewMs", acc.clockSkewMs ?: JSONObject.NULL)
        put("reconnectAttempt", acc.reconnectAttempt)
        put("authRetryCount", acc.authRetryCount)
        put("autoReconnect", acc.autoReconnect)
        val cd = JSONObject()
        for ((k, v) in acc.cooldownUntilByRoom) cd.put(k, v)
        put("cooldownUntilByRoom", cd)
        put("profile", acc.profile ?: JSONObject.NULL)
        put("messagesSent", acc.messagesSent.get())
        put("kicksSent", acc.kicksSent.get())
        put("connectedAt", acc.connectedAt ?: JSONObject.NULL)
    }

    private fun buildAutoLoopJson(): JSONObject = JSONObject().apply {
        put("running", autoLoopRunning)
        put("intervalMs", autoLoopIntervalMs)
        put("maxCycles", autoLoopMaxCycles)
        put("cycle", autoLoopCycle)
        put("totalSent", autoLoopTotalSent)
        put("statusText", autoLoopStatusText)
    }

    private fun buildVoteKickConfigJson(): JSONObject = JSONObject().apply {
        put("roomId", vkRoomId)
        put("timerKickAllMs", vkTimerKickAllMs)
        put("kickLimitPerSec", vkKickLimitPerSec)
        put("delaySocketMs", vkDelaySocketMs)
        put("delayTargetMs", vkDelayTargetMs)
        put("delayMs", vkDelayMs)
        put("loopCount", vkLoopCount)
        put("targetOrder", vkTargetOrder)
        put("kickMethod", vkKickMethod)
        put("targets", listToJsonArray(vkTargets))
        put("whitelist", listToJsonArray(vkWhitelist))
        put("suicideEnabled", vkSuicideEnabled)
        put("suicideCount", vkSuicideCount)
        put("autoKickLoop", vkAutoKickLoop)
    }

    private fun buildVoteTimerJson(): JSONObject {
        val now = System.currentTimeMillis()
        val deadline = vtServerDeadlineMs
        val remaining = if (vtRunning && deadline != null) max(0L, deadline - now) else vtRemainingMs
        return JSONObject().apply {
            put("runSeq", voteRunSeq.get())
            put("awaitingReset", vtAwaitingReset)
            put("running", vtRunning)
            put("initialMs", vtInitialMs)
            put("remainingMs", remaining)
            put("detectedLagMs", vtDetectedLagMs)
            put("serverDeadlineMs", deadline ?: JSONObject.NULL)
            put("updatedAtServerMs", vtUpdatedAtMs)
            put("source", vtSource)
            put("triggeredKickAll", vtTriggeredKickAll)
            put("detectedRoomId", vtDetectedRoomId ?: JSONObject.NULL)
            put("detectedTarget", vtDetectedTarget ?: JSONObject.NULL)
            put("lastEventText", vtLastEventText ?: JSONObject.NULL)
        }
    }

    private fun buildKickedTargetsArray(): JSONArray = listToJsonArray(kickedTargetsOrdered.toList())

    private fun buildBankJson(): JSONObject = JSONObject().apply {
        put("loggedIn", bankLoggedIn)
        put("username", bankUsername)
        put("balance", bankBalance)
        put("lastError", bankLastError ?: JSONObject.NULL)
    }

    private fun buildFlatRunJson(): JSONObject = JSONObject().apply {
        put("running", flatRunning)
        put("statusText", flatStatusText)
        put("totalCount", flatTotalCount)
        put("processedCount", flatProcessedCount)
        put("sentCount", flatSentCount)
        put("successCount", flatSuccessCount)
        put("failCount", flatFailCount)
        val arr = JSONArray()
        flatRows.forEach { arr.put(it) }
        put("rows", arr)
    }

    private fun buildFloodJson(): JSONObject = JSONObject().apply {
        put("running", floodRunning)
        put("mode", floodMode ?: JSONObject.NULL)
        put("roomId", floodRoomId)
        put("delayFloodMs", floodDelayFloodMs)
        put("delayFastrollMs", floodDelayFastrollMs)
        put("delayRollfloodMs", floodDelayRollfloodMs)
        put("sentCount", floodSentCount)
        put("failedCount", floodFailedCount)
        put("currentLoop", floodCurrentLoop)
        put("currentLineIndex", floodCurrentLineIndex)
        put("statusText", floodStatusText)
        put("startedAt", floodStartedAt ?: JSONObject.NULL)
    }

    private fun buildGuardJson(): JSONObject {
        val ga = guardAccount
        return JSONObject().apply {
            put("loggedIn", ga != null && !ga.token.isNullOrBlank())
            put("username", ga?.username ?: "")
            put("phase", ga?.phase ?: "disconnected")
            put("activeRoom", ga?.activeRoom ?: JSONObject.NULL)
            put("joinedRooms", listToJsonArray(ga?.joinedRooms?.toList() ?: emptyList()))
            put("latencyMs", ga?.latencyMs ?: JSONObject.NULL)
            put("lastError", ga?.lastError ?: JSONObject.NULL)
            put("roomId", guardRoomId)
            put("kickDelayMs", guardKickDelayMs)
            val uArr = JSONArray()
            guardRoomUsers.forEach { uArr.put(it) }
            put("roomUsers", uArr)
            put("targets", listToJsonArray(guardTargets))
            put("filters", listToJsonArray(guardFilters))
            put("autoListingUsers", guardAutoListingUsers)
            put("autoKickOnEnter", guardAutoKickOnEnter)
            put("banRun", JSONObject().apply {
                put("running", guardBanRunning)
                put("action", guardBanAction ?: JSONObject.NULL)
                put("roomId", guardBanRoomId)
                put("totalCount", guardBanTotal)
                put("sentCount", guardBanSent)
                put("failedCount", guardBanFailed)
                put("currentTarget", guardBanCurrentTarget ?: JSONObject.NULL)
                put("statusText", guardBanStatusText)
            })
        }
    }

    fun getSnapshot(includeLogs: Boolean = false, includeRoomEvents: Boolean = false): JSONObject {
        synchronized(snapshotLock) {
            val sortedAccounts = accounts.values.sortedWith(
                compareBy({ it.slotIndex ?: Int.MAX_VALUE }, { it.username.lowercase(Locale.US) })
            )
            val accountsArr = JSONArray()
            sortedAccounts.forEach { accountsArr.put(mapAccountState(it)) }

            val roomsObj = JSONObject()
            for ((k, v) in rooms) roomsObj.put(k, v)

            val eventsArr = JSONArray()
            val logsArr = JSONArray()
            synchronized(listLock) {
                if (includeRoomEvents) roomEvents.forEach { eventsArr.put(it) }
                if (includeLogs) logs.forEach { logsArr.put(it) }
            }

            return JSONObject().apply {
                put("engineInstanceId", engineInstanceId)
                put("snapshotSeq", snapshotSeq.getAndIncrement())
                put("serverTimeMs", System.currentTimeMillis())
                put("config", buildConfigJson())
                put("accounts", accountsArr)
                put("rooms", roomsObj)
                put("roomEvents", eventsArr)
                put("voteKickConfig", buildVoteKickConfigJson())
                put("voteKickRun", JSONObject().apply {
                    put("running", vkRunning)
                    put("sent", vkSent)
                    put("succeeded", vkSucceeded)
                    put("failed", vkFailed)
                    put("currentLoop", vkCurrentLoop)
                    put("totalLoops", vkTotalLoops)
                    put("startedAt", vkStartedAt ?: JSONObject.NULL)
                    put("lastResult", vkLastResult ?: JSONObject.NULL)
                })
                put("autoLoop", buildAutoLoopJson())
                put("voteTimer", buildVoteTimerJson())
                put("kickedTargets", buildKickedTargetsArray())
                put("bank", buildBankJson())
                put("flatRun", buildFlatRunJson())
                put("floodRun", buildFloodJson())
                put("guard", buildGuardJson())
                put("logs", logsArr)
            }
        }
    }

    fun destroy() {
        if (!destroyed.compareAndSet(false, true)) return
        cancelVoteKick.set(true)
        abortAutoLoopInternal(updateStatus = false)
        abortPendingFloodRuns()
        cancelGuardBan.set(true)
        vtKickAllTimer?.cancel(false)
        for (acc in accounts.values) {
            acc.manualDisconnect = true
            closeUdpSocketOnly(acc)
            acc.refreshTimer?.cancel(false)
        }
        guardAccount?.let {
            it.manualDisconnect = true
            closeUdpSocketOnly(it)
            it.refreshTimer?.cancel(false)
        }
        accounts.clear()
        guardAccount = null
        listeners.clear()
        try { scheduler.shutdownNow() } catch (_: Throwable) {}
        try { workerExecutor.shutdownNow() } catch (_: Throwable) {}
    }

    private fun sleepQuiet(ms: Long) {
        if (ms <= 0L) return
        try { Thread.sleep(ms) } catch (_: InterruptedException) {}
    }

    private fun sleepPreciseMs(ms: Double) {
        if (ms <= 0.0) return
        val totalNanos = (ms * 1_000_000.0).toLong()
        if (totalNanos <= 0L) return
        val millis = totalNanos / 1_000_000L
        val nanos = (totalNanos % 1_000_000L).toInt()
        try { Thread.sleep(millis, nanos) } catch (_: InterruptedException) {}
    }

    companion object {
        private val JSON_MEDIA = "application/json; charset=utf-8".toMediaType()
    }
}
