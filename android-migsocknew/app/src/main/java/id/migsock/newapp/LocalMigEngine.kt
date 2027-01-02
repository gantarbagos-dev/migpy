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
import javax.crypto.spec.SecretKeySpec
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
        @Volatile var sessionKeySpec: SecretKeySpec? = null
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
        @Volatile var lastErrorAtMs: Long? = null
        @Volatile var lastPingSentAt: String? = null
        @Volatile var lastPingSentNano: Long? = null
        @Volatile var lastPongAt: String? = null
        @Volatile var lastIncomingAtMs: Long? = null
        @Volatile var latencyMs: Int? = null
        @Volatile var rttMinMs: Int? = null
        @Volatile var rttAvgMs: Int? = null
        @Volatile var jitterMs: Int? = null
        @Volatile var clockSkewMs: Int? = null
        @Volatile var lastPingSentWallMs: Long = 0L
        @Volatile var packetLossPct: Int? = null
        val pingWindow = ArrayList<Boolean>()
        val udpSendErrors = AtomicInteger(0)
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
        @Volatile var lastKickTarget: String? = null
        @Volatile var lastKickTargetAtMs: Long = 0L
        @Volatile var lastKickTargetAmbiguousUntilMs: Long = 0L
        @Volatile var connectedAt: String? = null

        @Volatile var authTimer: ScheduledFuture<*>? = null
        @Volatile var handshakeResendTimer: ScheduledFuture<*>? = null
        @Volatile var lastHelloEnv: ByteArray? = null
        @Volatile var lastProofEnv: ByteArray? = null
        @Volatile var reconnectTimer: ScheduledFuture<*>? = null
        @Volatile var heartbeatTimer: ScheduledFuture<*>? = null
        @Volatile var pingTimeoutTimer: ScheduledFuture<*>? = null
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
        var cachedSendPacket: DatagramPacket? = null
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
    @Volatile private var vkDelayMs: Double = 0.0
    @Volatile private var vkLoopCount: Int = 120
    @Volatile private var vkTargetOrder: String = "ascending"
    @Volatile private var vkKickMethod: String = "rotary"
    @Volatile private var vkDelayWingchunMs: Long = 0L
    @Volatile private var wingchunTriggerTask: ScheduledFuture<*>? = null
    @Volatile private var lastWingchunKey: String = ""
    @Volatile private var lastWingchunAtMs: Long = 0L
    @Volatile private var vkTargets: List<String> = emptyList()
    @Volatile private var vkWhitelist: List<String> = emptyList()
    @Volatile private var vkSuicideEnabled: Boolean = false
    @Volatile private var vkSuicideCount: Int = 1
    @Volatile private var vkAutoKickLoop: Boolean = false
    @Volatile private var vkAutoDelay: Boolean = false

    @Volatile private var vkRunning: Boolean = false
    @Volatile private var vkSent: Int = 0
    @Volatile private var vkSucceeded: Int = 0
    @Volatile private var vkFailed: Int = 0
    @Volatile private var vkCurrentLoop: Int = 0
    @Volatile private var vkTotalLoops: Int = 0
    @Volatile private var vkStartedAt: String? = null
    @Volatile private var vkLastResult: String? = null
    @Volatile private var adaptiveWavePenaltyMs: Int = 0
    private val adaptiveThrottleHitsInLoop = java.util.concurrent.atomic.AtomicInteger(0)
    private val kickCooldownUntilByAcc = ConcurrentHashMap<String, Long>()
    private val kickThrottleStreakByAcc = ConcurrentHashMap<String, Int>()
    private val kickThrottleAccIdsInBurst = ConcurrentHashMap.newKeySet<String>()
    private val kickSkipTargetUntilByAcc = ConcurrentHashMap<String, Long>()
    private val counterVoteThreats = ConcurrentHashMap<String, Pair<Long, Int>>()
    private val ABSENT_OR_ALREADY_ERROR_RE = Regex("(NOT_IN_ROOM|NOT_IN_CHANNEL|ALREADY_VOTED|ALREADY_KICKED|VOTE_IN_PROGRESS|IMMUNE)", RegexOption.IGNORE_CASE)
    private val THROTTLE_ERROR_RE = Regex("(rate[\\s_-]*limit|too[\\s_-]*fast|slow[\\s_-]*down|flood|throttl|busy|try[\\s_-]*again|cooldown|limit[\\s_-]*exceed)", RegexOption.IGNORE_CASE)
    private val VOTE_INITIATOR_PATTERNS = listOf(
        Regex("\\b(?:by|oleh|from|dari)\\s+@?([a-z0-9._-]{2,32})\\b", RegexOption.IGNORE_CASE),
        Regex("\\b@?([a-z0-9._-]{2,32})\\s+(?:has\\s+)?(?:started|initiated|called|opened|memulai)\\s+(?:a\\s+)?(?:vote|kick)", RegexOption.IGNORE_CASE),
        Regex("\\b@?([a-z0-9._-]{2,32})\\s+(?:voted|votes|voting)\\s+(?:to\\s+)?kick", RegexOption.IGNORE_CASE)
    )
    private val cancelVoteKick = AtomicBoolean(false)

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

    private fun scheduleEmit(delayMs: Long = 140L) {
        if (destroyed.get()) return
        if (!emitPending.compareAndSet(false, true)) return
        val effectiveDelay = if (vkRunning) maxOf(220L, delayMs) else delayMs
        try {
            scheduler.schedule(Runnable {
                emitPending.set(false)
                emitNow()
            }, effectiveDelay, TimeUnit.MILLISECONDS)
        } catch (_: Throwable) {
            emitPending.set(false)
        }
    }

    private val isoDateFormat: ThreadLocal<SimpleDateFormat> = object : ThreadLocal<SimpleDateFormat>() {
        override fun initialValue(): SimpleDateFormat {
            return SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'", Locale.US).apply {
                timeZone = TimeZone.getTimeZone("UTC")
            }
        }
    }

    private fun nowIso(): String {
        return isoDateFormat.get()!!.format(Date())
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
                if (idx > 0) {
                    try {
                        Thread.sleep(idx * 65L)
                    } catch (_: InterruptedException) {
                        Thread.currentThread().interrupt()
                        return@Runnable
                    }
                }
                if (destroyed.get()) return@Runnable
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
        acc.lastPingSentWallMs = 0L
        acc.packetLossPct = null
        acc.udpSendErrors.set(0)
        acc.lastPongAt = null
        acc.lastIncomingAtMs = null
        acc.lastError = null
        acc.lastErrorCode = null
        acc.connectedAt = null
        acc.profile = null
        synchronized(acc.rttSamples) { acc.rttSamples.clear() }
        synchronized(acc.pingWindow) { acc.pingWindow.clear() }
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
        acc.handshakeResendTimer?.cancel(false); acc.handshakeResendTimer = null
        acc.lastHelloEnv = null
        acc.lastProofEnv = null
        acc.reconnectTimer?.cancel(false); acc.reconnectTimer = null
        acc.heartbeatTimer?.cancel(false); acc.heartbeatTimer = null
        acc.pingTimeoutTimer?.cancel(false); acc.pingTimeoutTimer = null
        acc.watchdogTimer?.cancel(false); acc.watchdogTimer = null
        acc.leaveDelayTimer?.cancel(false); acc.leaveDelayTimer = null
        cancelAccountPendingJoin(acc, false)
        val sock = acc.udpSocket
        acc.udpSocket = null
        acc.udpSessionId = 0L
        acc.sessionKey = null
        acc.sessionKeySpec = null
        acc.cachedRoutingToken = null
        synchronized(acc.sendLock) {
            acc.cachedSendPacket = null
        }
        try { sock?.close() } catch (_: Throwable) {}
    }

    private fun startUdpHandshake(acc: InternalAccount, retryAttempt: Int, suppressEmit: Boolean = false) {
        if (destroyed.get() || acc.manualDisconnect || acc.token.isNullOrBlank()) return
        closeUdpSocketOnly(acc)
        acc.authRetryCount = retryAttempt
        acc.phase = "udp_hello"
        acc.clientNonce = MigPyProtocol.randomBytes(16)
        acc.packetLossPct = null
        acc.udpSendErrors.set(0)
        synchronized(acc.pingWindow) { acc.pingWindow.clear() }
        if (suppressEmit) scheduleEmit(25L) else emitNow()

        val sock = try {
            DatagramSocket().apply {
                soTimeout = 0
                receiveBufferSize = 256 * 1024
                sendBufferSize = 256 * 1024
                try { trafficClass = 0x10 } catch (_: Throwable) {}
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
        acc.lastHelloEnv = helloEnv
        acc.lastProofEnv = null
        sendDatagram(acc, helloEnv, MigPyProtocol.OP_HELLO, "OP_HELLO (v4)")

        val resendCount = AtomicInteger(0)
        acc.handshakeResendTimer = scheduler.scheduleAtFixedRate(Runnable {
            if (destroyed.get() || acc.manualDisconnect || acc.udpSocket !== sock || acc.phase == "ready") {
                acc.handshakeResendTimer?.cancel(false)
                acc.handshakeResendTimer = null
                return@Runnable
            }
            if (resendCount.incrementAndGet() > 6) {
                acc.handshakeResendTimer?.cancel(false)
                acc.handshakeResendTimer = null
                return@Runnable
            }
            val proof = acc.lastProofEnv
            val hello = acc.lastHelloEnv
            if (acc.phase == "udp_challenge" && proof != null) {
                sendDatagram(acc, proof, MigPyProtocol.OP_HELLO_PROOF, "OP_HELLO_PROOF (retry)", true)
            } else if (acc.phase == "udp_hello" && hello != null) {
                sendDatagram(acc, hello, MigPyProtocol.OP_HELLO, "OP_HELLO (retry)", true)
            }
        }, 1500L, 1500L, TimeUnit.MILLISECONDS)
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
            val backoff = 1000L * (1L shl acc.authRetryCount.coerceAtMost(4))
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
            synchronized(acc.sendLock) {
                var dp = acc.cachedSendPacket
                if (dp == null) {
                    dp = DatagramPacket(packet, packet.size, addr, udpPort)
                    acc.cachedSendPacket = dp
                } else {
                    dp.setData(packet, 0, packet.size)
                    dp.address = addr
                    dp.port = udpPort
                }
                sock.send(dp)
            }
            if (!skipLog && opcode != MigPyProtocol.OP_HEARTBEAT) {
                addLog("send", acc.id, acc.username, "UDP", frameType, opcode)
            }
            true
        } catch (err: Throwable) {
            acc.udpSendErrors.incrementAndGet()
            if (!skipLog) addLog("system", acc.id, acc.username, "UDP", "send.error", opcode, JSONObject().put("error", err.message ?: "send fail"))
            scheduleEmit(100)
            false
        }
    }

    private fun getOrCreateRoutingToken(acc: InternalAccount, roomId: String, forceRefresh: Boolean = false): ByteArray {
        val sk = acc.sessionKey ?: return ByteArray(0)
        val now = System.currentTimeMillis()
        val cached = acc.cachedRoutingToken
        if (!forceRefresh && cached != null && cached.isNotEmpty() && acc.cachedRoutingRoomId == roomId && now - acc.cachedRoutingIssuedMs < 240_000L) {
            return cached
        }
        val rt = MigPyProtocol.encodeRoutingToken(acc.udpSessionId, acc.userId, roomId, sk, acc.sessionKeySpec)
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
        skipLog: Boolean = false,
        forceRefreshRoutingToken: Boolean = false
    ): Boolean {
        val sk = acc.sessionKey ?: return false
        if (acc.udpSocket == null || acc.udpSessionId == 0L) return false
        val seqVal = acc.seq.getAndIncrement()
        val rt = getOrCreateRoutingToken(acc, roomId, forceRefreshRoutingToken)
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
            routingToken = rt,
            sessionKeySpec = acc.sessionKeySpec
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
                acc.lastProofEnv = proofEnv
                sendDatagram(acc, proofEnv, MigPyProtocol.OP_HELLO_PROOF, "OP_HELLO_PROOF (v4)")
                scheduleEmit(25)
            }

            MigPyProtocol.OP_HELLO_OK -> {
                acc.authTimer?.cancel(false)
                acc.authTimer = null
                acc.handshakeResendTimer?.cancel(false)
                acc.handshakeResendTimer = null
                acc.lastHelloEnv = null
                acc.lastProofEnv = null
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
                acc.sessionKeySpec = SecretKeySpec(sk, "HmacSHA256")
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
                acc.pingTimeoutTimer?.cancel(false)
                acc.pingTimeoutTimer = null
                val sentNano = acc.lastPingSentNano
                if (sentNano != null) {
                    val rttMs = max(1, ((System.nanoTime() - sentNano) / 1_000_000L).toInt())
                    acc.lastPingSentNano = null
                    acc.lastPingSentWallMs = 0L
                    acc.latencyMs = rttMs
                    synchronized(acc.pingWindow) {
                        acc.pingWindow.add(true)
                        if (acc.pingWindow.size > 20) acc.pingWindow.removeAt(0)
                        val lost = acc.pingWindow.count { !it }
                        acc.packetLossPct = kotlin.math.round((lost * 100.0) / acc.pingWindow.size).toInt()
                    }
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
                    val nowErr = System.currentTimeMillis()
                    acc.lastError = msg
                    acc.lastErrorAtMs = nowErr
                    if (vkRunning) {
                        val isAlreadyVoted = msg.contains("ALREADY_VOTED", true)
                        val isVoteInProgress = msg.contains("VOTE_IN_PROGRESS", true)
                        if (isAlreadyVoted || isVoteInProgress) {
                            val remainingTargets = vkTargets.filter { it.isNotBlank() && !isTargetKicked(it) }
                            val unambiguousTarget = when {
                                remainingTargets.size == 1 -> remainingTargets[0].trim().lowercase(Locale.US)
                                acc.lastKickTarget.isNullOrBlank() || acc.lastKickTargetAtMs <= 0L || nowErr - acc.lastKickTargetAtMs >= 15_000L -> null
                                acc.lastKickTargetAmbiguousUntilMs > nowErr -> null
                                else -> acc.lastKickTarget?.trim()?.lowercase(Locale.US)
                            }
                            if (!unambiguousTarget.isNullOrEmpty()) {
                                val pairKey = "${acc.id}|$unambiguousTarget"
                                val until = nowErr + if (isAlreadyVoted) 450L else 120L
                                val prevUntil = kickSkipTargetUntilByAcc[pairKey] ?: 0L
                                if (until > prevUntil) kickSkipTargetUntilByAcc[pairKey] = until
                            }
                        } else if (!ABSENT_OR_ALREADY_ERROR_RE.containsMatchIn(msg) && THROTTLE_ERROR_RE.containsMatchIn(msg)) {
                            val nextStreak = min(5, (kickThrottleStreakByAcc[acc.id] ?: 0) + 1)
                            kickThrottleStreakByAcc[acc.id] = nextStreak
                            val perSocketBackoffMs = min(250L, kotlin.math.round(35.0 * Math.pow(1.6, (nextStreak - 1).toDouble())).toLong())
                            kickCooldownUntilByAcc[acc.id] = nowErr + perSocketBackoffMs
                            kickThrottleAccIdsInBurst.add(acc.id)
                            adaptiveThrottleHitsInLoop.incrementAndGet()
                        }
                    }
                    scheduleEmit(80)
                }
            }

            MigPyProtocol.OP_ROOM_STATE -> {
                val stateBuf = extractBody(env, listOf(22, 20, 21, 25))
                val stateJson = if (stateBuf.isNotEmpty()) MigPyProtocol.decodeAppEventJson(stateBuf) else null
                val stateMap = if (stateJson == null) MigPyProtocol.parseProtobufMap(stateBuf) else emptyMap()
                val roomFromState = if (stateJson != null) {
                    val d = stateJson.optJSONObject("data")
                    val rObj = d?.optJSONObject("room")
                    pickNonBlankString(
                        d?.optString("roomId"),
                        d?.optString("room_id"),
                        d?.optString("room"),
                        d?.optString("slug"),
                        rObj?.optString("roomId"),
                        rObj?.optString("room_id"),
                        rObj?.optString("slug"),
                        rObj?.optString("id"),
                        stateJson.optString("roomId"),
                        stateJson.optString("room_id"),
                        stateJson.optString("room"),
                        stateJson.optString("slug")
                    )
                } else {
                    stateMap[1]?.bytes?.let { String(it, StandardCharsets.UTF_8).replace("\u0000", "").trim() } ?: ""
                }
                val pendingRoomSnapshot = acc.pendingJoinRoom
                val roomId = roomFromState.ifBlank {
                    pendingRoomSnapshot
                        ?: acc.desiredRooms.firstOrNull()
                        ?: acc.activeRoom
                        ?: vkRoomId.ifBlank { "unknown" }
                }
                val nowStateMs = System.currentTimeMillis()
                var leftUntil = acc.leftCooldownUntilByRoom[roomId.lowercase(Locale.US)] ?: 0L
                if (leftUntil <= nowStateMs) {
                    for ((leftKey, until) in acc.leftCooldownUntilByRoom) {
                        if (until > nowStateMs && roomsLooselyMatch(leftKey, roomId)) {
                            leftUntil = until
                            break
                        }
                    }
                }
                val isWanted = acc.desiredRooms.any { roomsLooselyMatch(it, roomId) } ||
                    (pendingRoomSnapshot != null && roomsLooselyMatch(pendingRoomSnapshot, roomId)) ||
                    (roomFromState.isNotBlank() && acc.desiredRooms.isNotEmpty() && acc.joinedRooms.isEmpty())
                if (!isWanted && nowStateMs < leftUntil) {
                    resolvePendingJoin(acc, roomId, false, allowEmptyJoinedMatch = true)
                    sendAuthenticatedFrame(acc, MigPyProtocol.OP_LEAVE, 21, MigPyProtocol.encodeRoomRefBody(roomId), true, roomId, "OP_LEAVE", true)
                    return
                }
                val isPendingMatch = pendingRoomSnapshot != null && (
                    roomsLooselyMatch(pendingRoomSnapshot, roomId) ||
                        (roomFromState.isNotBlank() && acc.joinedRooms.isEmpty())
                    )
                if (roomFromState.isNotBlank()) {
                    canonicalRoomNames[roomFromState.lowercase(Locale.US)] = roomFromState
                    if (isPendingMatch && pendingRoomSnapshot != null) {
                        canonicalRoomNames[pendingRoomSnapshot.lowercase(Locale.US)] = roomFromState
                    }
                    for (desired in acc.desiredRooms.toList()) {
                        if (roomsLooselyMatch(desired, roomFromState) || (isPendingMatch && acc.desiredRooms.size == 1)) {
                            canonicalRoomNames[desired.lowercase(Locale.US)] = roomFromState
                        }
                    }
                }
                val prevActive = acc.activeRoom?.trim().orEmpty()
                acc.joinedRooms.removeIf { it != roomId && roomsLooselyMatch(it, roomId) }
                acc.joinedRooms.add(roomId)
                acc.desiredRooms.add(roomId)
                acc.activeRoom = roomId
                if (prevActive.isEmpty() || prevActive != roomId) {
                    acc.cachedRoutingToken = null
                    getOrCreateRoutingToken(acc, roomId, forceRefresh = true)
                }
                resolvePendingJoin(acc, roomId, true, allowEmptyJoinedMatch = roomFromState.isNotBlank() && isPendingMatch)

                val members = if (stateJson == null) MigPyProtocol.parseRoomStateMembers(stateBuf) else emptyList()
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
                val existingRoom = rooms[roomId]
                val existingUsersLen = existingRoom?.optJSONArray("users")?.length() ?: 0
                if (roomId != "unknown" && (existingRoom == null || (!vkRunning && usersArr.length() >= existingUsersLen && usersArr.length() > 0))) {
                    val roomNameAlias = existingRoom?.optString("roomName")?.ifBlank { null }
                        ?: pendingRoomSnapshot?.ifBlank { null }
                        ?: vkRoomId.ifBlank { roomId }
                    rooms[roomId] = JSONObject().apply {
                        put("roomId", roomId)
                        put("roomName", roomNameAlias)
                        put("owner", existingRoom?.optString("owner", "") ?: "")
                        put("description", existingRoom?.optString("description", "") ?: "")
                        put("users", if (usersArr.length() > 0) usersArr else (existingRoom?.optJSONArray("users") ?: JSONArray()))
                        put("updatedAt", nowIso())
                        put("queriedBy", acc.username)
                    }
                }
                if (members.isNotEmpty() && acc === guardAccount) {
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
                if (!vkRunning) {
                    addRoomEvent(roomId, "joined", acc.username, "Bergabung ke room $roomId (${members.size} pengguna).", acc.username)
                    addLog("recv", acc.id, acc.username, "APP_FRAME", "OP_ROOM_STATE", opcode, JSONObject().put("roomId", roomId).put("memberCount", members.size))
                }
                scheduleEmit(if (floodRunning || vkRunning) 120L else 25L)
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
        val eventName = json.optString("event").ifBlank { data.optString("event") }.trim()
        val eventNameLower = eventName.lowercase(Locale.US)
        val action = data.optString("action").ifBlank { json.optString("action") }.trim().lowercase(Locale.US)
        val statusLower = data.optString("status").ifBlank { json.optString("status") }.trim().lowercase(Locale.US)
        val resultLower = data.optString("result").ifBlank { json.optString("result") }.trim().lowercase(Locale.US)
        val errCode = json.optString("error").ifBlank { data.optString("error") }.trim()
        val roomId = data.optString("roomId").ifBlank {
            data.optString("room_id").ifBlank {
                json.optString("roomId").ifBlank {
                    json.optString("room_id").ifBlank { acc.activeRoom ?: vkRoomId.ifBlank { "system" } }
                }
            }
        }.trim()
        val text = data.optString("message").ifBlank {
            data.optString("text").ifBlank {
                data.optString("content").ifBlank {
                    json.optString("message").ifBlank { json.optString("text").ifBlank { eventName } }
                }
            }
        }.trim()
        val sender = data.optString("username").ifBlank {
            data.optString("sender").ifBlank {
                data.optString("user").ifBlank { json.optString("username").ifBlank { "room" } }
            }
        }.trim()
        val combined = listOf(text, eventName, action, statusLower, errCode, data.optString("reason")).filter { it.isNotBlank() }.joinToString(" ").trim()
        val lowerCombined = combined.lowercase(Locale.US)

        // Handle user re-enter clearing kicked status
        val isLeaveAction = Regex("\\b(leave|left|exit|user_left|member_left|member_remove)\\b", RegexOption.IGNORE_CASE).containsMatchIn(action) ||
            Regex("\\b(leave|left|exit|user_left|member_left|member_remove)\\b", RegexOption.IGNORE_CASE).containsMatchIn(eventNameLower)
        val isKickRelated = eventNameLower.contains("kick") || action.contains("kick")
        val isEnterAction = errCode.isEmpty() && !isLeaveAction && !isKickRelated && (
            Regex("(enter|join|member_add)", RegexOption.IGNORE_CASE).containsMatchIn(eventNameLower) ||
                Regex("(enter|join|add)", RegexOption.IGNORE_CASE).containsMatchIn(action) ||
                isRoomEnteredNotice(text, sender)
            )
        if (isEnterAction) {
            val entered = data.optString("username").ifBlank {
                data.optString("user").ifBlank {
                    json.optString("username").ifBlank { extractEnteredUsername(text, sender).orEmpty() }
                }
            }.trim()
            if (entered.isNotEmpty()) {
                clearKickedForReenteredUser(entered, roomId)
            }
        }

        val isRejectedOrPending =
            (data.has("success") && !data.optBoolean("success", true)) ||
                (json.has("success") && !json.optBoolean("success", true)) ||
                (data.has("kicked") && !data.optBoolean("kicked", true)) ||
                (json.has("kicked") && !json.optBoolean("kicked", true)) ||
                statusLower in setOf("failed", "fail", "error", "rejected", "denied", "cancelled", "expired", "not_in_room", "voting", "started", "pending") ||
                isVoteKickNoticeText(combined) ||
                isNegativeOrNonKickText(combined)

        val isPlainChatEvent =
            Regex("(^|\\.|_)(chat|message|msg|room_message|say)$").containsMatchIn(eventNameLower) ||
                action in setOf("message", "chat", "msg", "say")

        val hasPositiveKickSignal =
            (eventNameLower == "room" && action in setOf("kicked", "user_kicked", "member_kicked")) ||
                Regex("(^|\\.|_)(kicked|user_kicked|member_kicked|room_kick|kick_confirmed|kick_success)$").containsMatchIn(eventNameLower) ||
                (data.has("kicked") && data.optBoolean("kicked", false)) ||
                (json.has("kicked") && json.optBoolean("kicked", false)) ||
                statusLower == "kicked" || statusLower == "passed" ||
                resultLower == "kicked" || resultLower == "passed" ||
                (!isPlainChatEvent && isRoomKickedNotice(text))

        val confirmedKick = errCode.isEmpty() && !isRejectedOrPending && hasPositiveKickSignal
        if (confirmedKick) {
            val guardLower = guardAccount?.username?.trim()?.lowercase(Locale.US).orEmpty()
            val explicitTarget = listOf(
                data.optString("kickedUser"),
                data.optString("victim"),
                data.optString("target"),
                data.optString("username"),
                data.optString("user"),
                json.optString("target"),
                json.optString("username")
            ).map { it.trim() }.firstOrNull { it.isNotEmpty() && it.lowercase(Locale.US) != guardLower }.orEmpty()
            val matched = explicitTarget.ifBlank { extractKickedTargetFromNotice(text, roomId).orEmpty() }
            if (matched.isNotEmpty()) {
                markTargetKicked(matched, roomId, confirmed = true)
            }
            if (vtRunning) resetVoteTimerInternal()
        } else if (errCode.isEmpty() && isVoteKickNoticeText(combined) && !isNegativeOrNonKickText(combined)) {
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

        val logAction = when {
            confirmedKick -> "kicked"
            isEnterAction -> "joined"
            isLeaveAction || lowerCombined.contains("left") -> "left"
            else -> "message"
        }
        if (logAction == "joined" && acc === guardAccount && guardAutoKickOnEnter && sender.isNotBlank()) {
            val isTarget = guardTargets.any { it.equals(sender, true) } || guardFilters.any { sender.contains(it, true) }
            if (isTarget) {
                workerExecutor.execute { sendGuardKick(roomId, sender) }
            }
        }
        if (!vkRunning && !floodRunning && text.isNotBlank()) {
            addRoomEvent(roomId, logAction, sender, text, acc.username)
            scheduleEmit(120L)
        }
    }

    private fun handleIncomingTextNotice(acc: InternalAccount, roomId: String, sender: String, text: String, combined: String, opcode: Int) {
        val lower = combined.lowercase(Locale.US)
        val isSystemSender = sender.isBlank() ||
            Regex("^(room|system|server|admin|bot|notice|moderator|mod)$", RegexOption.IGNORE_CASE).matches(sender.trim())
        val hasStrictServerKickPhrase = Regex(
            "\\b(has\\s+been\\s+kicked|was\\s+kicked|has\\s+been\\s+booted|was\\s+booted|telah\\s+dikick|berhasil\\s+dikick|telah\\s+dikeluarkan|terkick)\\b",
            RegexOption.IGNORE_CASE
        ).containsMatchIn(combined)
        val confirmedKick = isRoomKickedNotice(combined) && (isSystemSender || hasStrictServerKickPhrase)
        if (confirmedKick) {
            val matched = extractKickedTargetFromNotice(combined, roomId)
                ?: if (isSystemSender) findKickedTargetMatch(sender, roomId) else null
            if (matched != null) {
                markTargetKicked(matched, roomId, confirmed = true)
            }
            if (vtRunning) resetVoteTimerInternal()
        } else if (isVoteKickNoticeText(combined) && !isNegativeOrNonKickText(combined)) {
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
        } else if (isRoomEnteredNotice(combined, sender)) {
            val entered = extractEnteredUsername(combined, sender)
            if (entered != null) {
                clearKickedForReenteredUser(entered, roomId)
            }
        }
        val action = when {
            confirmedKick -> "kicked"
            isRoomEnteredNotice(combined, sender) -> "joined"
            lower.contains("left") || lower.contains("has exited") || lower.contains("telah keluar") -> "left"
            else -> if (opcode == MigPyProtocol.OP_KICK_RESULT) "system" else "message"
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

    private fun isVoteKickNoticeText(text: String): Boolean {
        val clean = text.trim()
        if (clean.isEmpty()) return false
        return Regex("\\b(kicked\\s+off|vote\\s+to\\s+kick|voted?\\s+(?:to\\s+)?kick|voting\\s+(?:to\\s+)?kick|being\\s+voted\\s+off|is\\s+being\\s+voted|vote[\\s_-]*kick|kick[\\s_-]*vote|votekick|kickvote|sedang\\s+divote|divote\\s*kick)\\b", RegexOption.IGNORE_CASE)
            .containsMatchIn(clean) ||
            (Regex("\\b(vote[sd]?|voting)\\b", RegexOption.IGNORE_CASE).containsMatchIn(clean) &&
                Regex("\\bkick(?:ed|ing)?\\b", RegexOption.IGNORE_CASE).containsMatchIn(clean))
    }

    private fun isNegativeOrNonKickText(text: String): Boolean {
        val clean = text.trim()
        if (clean.isEmpty()) return false
        if (clean.contains("?")) return true
        return Regex("KICK_TARGET_NOT_IN_ROOM|TARGET_NOT_IN_ROOM|USER_NOT_IN_ROOM|NOT_IN_ROOM|NOT_IN_CHANNEL", RegexOption.IGNORE_CASE)
            .containsMatchIn(clean) ||
            Regex("\\b(fail|failed|gagal|cannot|unable|denied|permission|forbidden|unauthorized|not\\s+allowed|not\\s+in\\s+room|immune|cooldown|rate\\s*limit|reject|rejected|error|invalid|not\\s+kicked|not\\s+been\\s+kicked|wasn'?t\\s+kicked|hasn'?t\\s+been\\s+kicked|isn'?t\\s+kicked|never\\s+kicked|almost\\s+kicked|nearly\\s+kicked|will\\s+be\\s+kicked|would\\s+be\\s+kicked|might\\s+be\\s+kicked|could\\s+be\\s+kicked|about\\s+to\\s+be\\s+kicked|soon\\s+kicked|nobody\\s+kicked|no\\s+one\\s+kicked|0\\s+kicked|not\\s+yet\\s+kicked|belum\\s+terkick|belum\\s+dikick|tidak\\s+dikick|gagal\\s+dikick|batal|cancel|cancelled|expired|pending|started|dimulai|needed|kurang|wait|in\\s*progress)\\b", RegexOption.IGNORE_CASE)
                .containsMatchIn(clean)
    }

    private fun normalizeKickNoticeText(text: String): String {
        return text.replace(Regex("\\u001B\\[[0-9;?]*[A-Za-z]"), " ")
            .replace("\u0000", "")
            .replace(Regex("\\s+"), " ")
            .trim()
            .replace(
                Regex("\\s*[\\[(][^\\])\\n]{1,16}[\\])]\\s*(?=(?:has\\s+been\\s+kicked|was\\s+kicked|is\\s+kicked|kicked|has\\s+been\\s+booted|was\\s+booted|booted|voted\\s+off|telah\\s+dikick|telah\\s+dikeluarkan|terkick)\\b)", RegexOption.IGNORE_CASE),
                " "
            )
    }

    private fun isRoomKickedNotice(text: String): Boolean {
        val clean = normalizeKickNoticeText(text)
        if (clean.isEmpty()) return false
        if (isVoteKickNoticeText(clean) || isNegativeOrNonKickText(clean)) return false
        return Regex("\\b(has\\s+been\\s+kicked|was\\s+kicked|is\\s+kicked|kicked\\s+from|kicked\\s+out|has\\s+been\\s+booted|was\\s+booted|booted\\s+from|booted\\s+out|voted\\s+off|telah\\s+dikick|berhasil\\s+dikick|telah\\s+dikeluarkan|terkick)\\b", RegexOption.IGNORE_CASE)
            .containsMatchIn(clean) ||
            Regex("(?:^|\\s)(?!(?:not|never|be|been|get|getting|got|already|will|would|could|should|may|might|can|to|if|when|vote|votes|voting|being|just|someone|anyone|everyone|nobody|user|target|member|player|account|akun|room|channel|who|almost|nearly|soon|belum|tidak|tak|bukan|gagal|mau|akan|bisa|by|oleh)\\b)[a-z0-9_.-]{2,32}\\s+(?:kicked|booted)\\s+(?:by|from|out)\\b", RegexOption.IGNORE_CASE)
                .containsMatchIn(clean) ||
            Regex("(?:^|\\s)(?!(?:not|never|be|been|get|getting|got|already|will|would|could|should|may|might|can|to|if|when|vote|votes|voting|being|just|someone|anyone|everyone|nobody|user|target|member|player|account|akun|room|channel|who|almost|nearly|soon|belum|tidak|tak|bukan|gagal|mau|akan|bisa|by|oleh)\\b)[a-z0-9_.-]{2,32}\\s+kicked(?:\\s*$|[.!])", RegexOption.IGNORE_CASE)
                .containsMatchIn(clean)
    }

    private fun findKickedTargetMatch(candidate: String, roomId: String?): String? {
        val clean = candidate.trim()
        if (clean.isEmpty()) return null
        val lower = clean.lowercase(Locale.US)
        val guardLower = guardAccount?.username?.trim()?.lowercase(Locale.US).orEmpty()
        if (guardLower.isNotEmpty() && lower == guardLower) return null
        guardTargets.firstOrNull { it.equals(clean, true) }?.let { return it }
        vkTargets.firstOrNull { it.equals(clean, true) }?.let { return it }
        if (!roomId.isNullOrBlank()) {
            val matchedRoom = rooms.values.firstOrNull {
                roomsLooselyMatch(it.optString("roomId"), roomId) ||
                    (it.optString("roomName").isNotBlank() && roomsLooselyMatch(it.optString("roomName"), roomId))
            }
            matchedRoom?.optJSONArray("users")?.let { arr ->
                for (i in 0 until arr.length()) {
                    val u = arr.optJSONObject(i)?.optString("username").orEmpty().trim()
                    if (u.equals(clean, true)) return u
                }
            }
        }
        return null
    }

    private fun findWithWordBoundary(text: String, candidates: List<String>): String? {
        val lowerText = text.lowercase(Locale.US)
        val sorted = candidates.distinctBy { it.lowercase(Locale.US) }.sortedByDescending { it.length }
        for (name in sorted) {
            val cleanName = name.trim()
            if (cleanName.length < 2) continue
            val lowerName = cleanName.lowercase(Locale.US)
            var idx = lowerText.indexOf(lowerName)
            while (idx != -1) {
                val beforeOk = idx == 0 || !isUsernameChar(lowerText[idx - 1])
                val endIdx = idx + lowerName.length
                val afterOk = endIdx >= lowerText.length || !isUsernameChar(lowerText[endIdx])
                if (beforeOk && afterOk) return cleanName
                idx = lowerText.indexOf(lowerName, idx + 1)
            }
        }
        return null
    }

    private fun isUsernameChar(c: Char): Boolean {
        return (c in 'a'..'z') || (c in '0'..'9') || c == '_' || c == '.' || c == '-'
    }

    private fun extractKickedTargetFromNotice(text: String, roomId: String?): String? {
        val clean = normalizeKickNoticeText(text)
        if (clean.isEmpty()) return null
        val mTargetFirst = Regex(
            "(?:^|\\s|\\]|\\*)([a-z0-9_.-]{2,32})\\s+(?:has\\s+been\\s+kicked|was\\s+kicked|is\\s+kicked|kicked\\s+from|kicked\\s+by|kicked\\s+out|has\\s+been\\s+booted|was\\s+booted|booted\\s+from|booted\\s+by|booted\\s+out|voted\\s+off|telah\\s+dikick|berhasil\\s+dikick|telah\\s+dikeluarkan|terkick)\\b",
            RegexOption.IGNORE_CASE
        ).find(clean)
        val firstCand = mTargetFirst?.groupValues?.get(1)?.trim().orEmpty()
        if (firstCand.isNotEmpty()) {
            findKickedTargetMatch(firstCand, roomId)?.let { return it }
        }
        val mActorKicked = Regex("\\bkicked\\s+([a-z0-9_.-]{2,32})\\b", RegexOption.IGNORE_CASE).find(clean)
        val secondCand = mActorKicked?.groupValues?.get(1)?.trim().orEmpty()
        if (secondCand.isNotEmpty() && !Regex("^(?:from|by|out|the|a|an|room|user|target|member|player|account|akun|oleh)$", RegexOption.IGNORE_CASE).matches(secondCand)) {
            findKickedTargetMatch(secondCand, roomId)?.let { return it }
        }
        // Strip kicker ("by <user>" / "oleh <user>") and room ("from <room>") clauses before fallback scan
        val sanitized = clean
            .replace(Regex("\\b(?:by|oleh)\\s+[\"'`*]*[@a-z0-9_.-]{2,34}(?:\\[\\d+\\])?[\"'`*]*", RegexOption.IGNORE_CASE), " ")
            .replace(Regex("\\b(?:from|dari)\\s+[\"'`*]*[@a-z0-9_.-]{2,64}[\"'`*]*", RegexOption.IGNORE_CASE), " ")
            .trim()
        if (sanitized.isEmpty()) return null
        val guardLower = guardAccount?.username?.trim()?.lowercase(Locale.US).orEmpty()
        val priority = mutableListOf<String>()
        for (t in guardTargets) if (!t.equals(guardLower, true)) priority.add(t)
        for (t in vkTargets) if (!t.equals(guardLower, true)) priority.add(t)
        findWithWordBoundary(sanitized, priority)?.let { return it }
        val fallback = mutableListOf<String>()
        if (!roomId.isNullOrBlank()) {
            val matchedRoom = rooms.values.firstOrNull {
                roomsLooselyMatch(it.optString("roomId"), roomId) ||
                    (it.optString("roomName").isNotBlank() && roomsLooselyMatch(it.optString("roomName"), roomId))
            }
            matchedRoom?.optJSONArray("users")?.let { arr ->
                for (i in 0 until arr.length()) {
                    val u = arr.optJSONObject(i)?.optString("username").orEmpty().trim()
                    if (u.isNotEmpty() && !u.equals(guardLower, true)) fallback.add(u)
                }
            }
        }
        return findWithWordBoundary(sanitized, fallback)
    }

    private fun isRoomEnteredNotice(text: String, sender: String): Boolean {
        val clean = text.trim()
        if (clean.isEmpty()) return false
        if (Regex("\\b(has\\s+been\\s+kicked|was\\s+kicked|is\\s+kicked|kicked\\s+from|telah\\s+dikick)\\b", RegexOption.IGNORE_CASE).containsMatchIn(clean)) {
            return false
        }
        if (Regex("\\b(has\\s+entered|entered\\s+(?:the\\s+)?room|has\\s+joined|joined\\s+(?:the\\s+)?room|masuk\\s+(?:ke\\s+)?room|telah\\s+masuk|user_joined|member_joined|room_join)\\b", RegexOption.IGNORE_CASE).containsMatchIn(clean)) {
            return true
        }
        if (Regex("(?:^|\\s|\\]|\\*)[a-z0-9_.-]{2,32}(?:\\s*[\\[(][^\\])]{1,16}[\\])])?\\s+(?:has\\s+)?(?:entered|joined)\\b", RegexOption.IGNORE_CASE).containsMatchIn(clean)) {
            return true
        }
        val sl = sender.trim().lowercase(Locale.US)
        return (sl == "room" || sl == "system" || sl == "server") &&
            Regex("\\b(entered|joined|masuk)\\b", RegexOption.IGNORE_CASE).containsMatchIn(clean)
    }

    private fun extractEnteredUsername(text: String, sender: String): String? {
        val clean = text.replace(
            Regex("\\s*[\\[(][^\\])\\n]{1,16}[\\])]\\s*(?=(?:has\\s+entered|entered(?:\\s+(?:the\\s+)?room)?|has\\s+joined|joined(?:\\s+(?:the\\s+)?room)?|masuk\\s+(?:ke\\s+)?room|telah\\s+masuk)\\b)", RegexOption.IGNORE_CASE),
            " "
        )
        val m = Regex("(?:^|\\s|\\]|\\*)([a-z0-9_.-]{2,32})\\s+(?:has\\s+entered|entered(?:\\s+(?:the\\s+)?room)?|has\\s+joined|joined(?:\\s+(?:the\\s+)?room)?|masuk\\s+(?:ke\\s+)?room|telah\\s+masuk)\\b", RegexOption.IGNORE_CASE)
            .find(clean)
        m?.groupValues?.get(1)?.trim()?.takeIf { it.isNotEmpty() }?.let { return it }
        val sc = sender.trim()
        if (sc.isNotEmpty() && sc.lowercase(Locale.US) !in setOf("room", "system", "server") &&
            Regex("^[a-z0-9_.-]{2,32}$", RegexOption.IGNORE_CASE).matches(sc)
        ) {
            return sc
        }
        return null
    }

    private fun extractTargetFromNotice(text: String, roomId: String): String? {
        val priority = mutableListOf<String>()
        priority.addAll(vkTargets)
        for (acc in accounts.values) priority.add(acc.username)
        findWithWordBoundary(text, priority)?.let { return it }
        val fallback = mutableListOf<String>()
        val matchedRoom = rooms.values.firstOrNull {
            roomsLooselyMatch(it.optString("roomId"), roomId) ||
                (it.optString("roomName").isNotBlank() && roomsLooselyMatch(it.optString("roomName"), roomId))
        }
        matchedRoom?.optJSONArray("users")?.let { arr ->
            for (i in 0 until arr.length()) {
                arr.optJSONObject(i)?.optString("username")?.trim()?.takeIf { it.isNotEmpty() }?.let { fallback.add(it) }
            }
        }
        return findWithWordBoundary(text, fallback)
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
        if (!target.isNullOrBlank()) {
            val suffix = "|${target.trim().lowercase(Locale.US)}"
            val it = kickSkipTargetUntilByAcc.keys.iterator()
            while (it.hasNext()) {
                if (it.next().endsWith(suffix)) it.remove()
            }
        }
        recordCounterVoteThreatFromText(text, 2)
        if (!target.isNullOrBlank()) {
            tryScheduleWingchunCounterKick(roomId, target)
        }
        scheduleKickAllOnVoteTimer(roomId, durationMs)
        emitNow()
    }

    private fun clearWingchunTrigger() {
        wingchunTriggerTask?.cancel(false)
        wingchunTriggerTask = null
    }

    private fun tryScheduleWingchunCounterKick(roomId: String, detectedTarget: String) {
        if (destroyed.get() || vkKickMethod != "wingchun") return
        val cleanTarget = detectedTarget.trim()
        val lowerTarget = cleanTarget.lowercase(Locale.US)
        if (lowerTarget.isEmpty() || isTargetKicked(lowerTarget)) return

        val inTargetList = vkTargets.firstOrNull { it.trim().equals(cleanTarget, true) } ?: return
        if (vkWhitelist.any { it.trim().equals(lowerTarget, true) }) return
        if (accounts.values.any { it.username.equals(lowerTarget, true) }) return

        val resolvedRoom = resolveCanonicalRoom(roomId.ifBlank { vkRoomId })
        val roomKey = resolvedRoom.lowercase(Locale.US).replace(Regex("[\\s-]+"), "-")
        val dedupKey = "$roomKey|$lowerTarget"
        val nowMs = System.currentTimeMillis()
        if (lastWingchunKey == dedupKey && nowMs - lastWingchunAtMs < 5_000L) return
        lastWingchunKey = dedupKey
        lastWingchunAtMs = nowMs

        val delayMs = vkDelayWingchunMs.coerceIn(0L, 600_000L)
        val sockDelay = vkDelaySocketMs.coerceAtLeast(0.0)
        clearWingchunTrigger()

        val fireAllOnTarget = Runnable {
            if (destroyed.get() || vkKickMethod != "wingchun" || isTargetKicked(inTargetList)) return@Runnable
            val split = splitKickAccountsForRoom(resolvedRoom)
            val allSocks = (split.first + split.second).filter {
                it.phase == "ready" && it.udpSocket != null && it.sessionKey != null
            }
            if (allSocks.isEmpty()) return@Runnable
            var sentCount = 0
            var pairCount = 0
            for (i in allSocks.indices) {
                if (destroyed.get() || vkKickMethod != "wingchun" || isTargetKicked(inTargetList)) break
                val acc = allSocks[i]
                if (acc.username.equals(lowerTarget, true)) continue
                val ok = sendKickCommand(acc, resolvedRoom, inTargetList, "kicked by migsockteam", true)
                if (ok) {
                    sentCount++
                    pairCount++
                }
                if (sockDelay > 0.0 && pairCount >= 2 && i < allSocks.size - 1) {
                    pairCount = 0
                    sleepPreciseMs(sockDelay)
                }
            }
            if (sentCount > 0) {
                vkLastResult = "Wingchun: $sentCount socket kick $inTargetList (delay ${delayMs}ms)"
                addLog(
                    direction = "send",
                    accountId = "duel-wingchun",
                    username = "$sentCount socket",
                    channel = "UDP",
                    frameType = "OP_KICK_WINGCHUN",
                    opcode = MigPyProtocol.OP_KICK,
                    payload = JSONObject()
                        .put("roomId", resolvedRoom)
                        .put("target", inTargetList)
                        .put("delayWingchunMs", delayMs)
                        .put("sent", sentCount)
                )
                scheduleEmit(20L)
            }
        }

        if (delayMs > 0L) {
            vkLastResult = "Wingchun terdeteksi: $inTargetList (menunggu ${delayMs}ms)..."
            scheduleEmit(20L)
            wingchunTriggerTask = scheduler.schedule(Runnable {
                wingchunTriggerTask = null
                workerExecutor.execute(fireAllOnTarget)
            }, delayMs, TimeUnit.MILLISECONDS)
        } else {
            workerExecutor.execute(fireAllOnTarget)
        }
    }

    private fun recordCounterVoteThreatFromText(text: String, weight: Int) {
        if (text.isBlank()) return
        for (re in VOTE_INITIATOR_PATTERNS) {
            val match = re.find(text) ?: continue
            val raw = match.groupValues.getOrNull(1)?.trim()?.trimStart('@').orEmpty()
            val lower = raw.lowercase(Locale.US)
            if (lower.length < 2 || lower.length > 32) continue
            if (lower in setOf("someone", "anyone", "everyone", "nobody", "user", "player", "member", "room", "channel", "system", "admin", "server", "vote", "votes", "voting", "kick", "kicked", "the", "you", "has", "was", "for", "from", "oleh", "dari")) continue
            if (accounts.values.any { it.username.equals(lower, true) }) continue
            if (vkWhitelist.any { it.trim().equals(lower, true) }) continue
            val now = System.currentTimeMillis()
            val expiredKeys = counterVoteThreats.entries.filter { now - it.value.first > 90_000L }.map { it.key }
            for (k in expiredKeys) counterVoteThreats.remove(k)
            val prev = counterVoteThreats[lower]
            counterVoteThreats[lower] = Pair(now, min(20, (prev?.second ?: 0) + max(1, weight)))
            return
        }
    }

    private fun vtRunSeqIncrement() = voteRunSeq.incrementAndGet()

    private fun scheduleKickAllOnVoteTimer(roomId: String, durationMs: Long) {
        vtKickAllTimer?.cancel(false)
        val cleanRoom = roomId.trim()
        val ready = accounts.values.filter { it.phase == "ready" }
        val inRoom = if (cleanRoom.isNotEmpty()) ready.filter { findMatchingJoinedRoom(it, cleanRoom) != null } else ready
        val pool = if (inRoom.isNotEmpty()) inRoom else ready
        val rttList = pool.mapNotNull { it.rttAvgMs ?: it.latencyMs }.filter { it > 0 }
        val jitterList = pool.mapNotNull { it.jitterMs }.filter { it >= 0 }
        val oneWayMs = if (rttList.isNotEmpty()) (kotlin.math.round(rttList.average()).toLong() / 2L).coerceIn(0L, 140L) else 0L
        val jitterLeadMs = if (jitterList.isNotEmpty()) (kotlin.math.round(jitterList.average()).toLong() / 2L).coerceIn(0L, 40L) else 0L
        val leadMs = (oneWayMs + jitterLeadMs).coerceAtMost(180L)
        val triggerInMs = max(0L, durationMs - vkTimerKickAllMs.coerceAtLeast(0L) - leadMs)
        vtKickAllTimer = scheduler.schedule(Runnable {
            if (!destroyed.get() && vtRunning && !vtTriggeredKickAll && vkTargets.isNotEmpty()) {
                vtTriggeredKickAll = true
                workerExecutor.execute {
                    try { runVoteKick(JSONObject().put("roomId", roomId), skipStartDelay = true) } catch (_: Throwable) {}
                }
                scheduleEmit(25L)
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
        kickSkipTargetUntilByAcc.clear()
    }

    fun resetServerVoteTimer(): JSONObject {
        val alreadyReset =
            !vtRunning &&
                !vtAwaitingReset &&
                !vtTriggeredKickAll &&
                vtRemainingMs == 60_000L &&
                vtSource == "reset"
        if (alreadyReset) {
            vtKickAllTimer?.cancel(false)
            vtKickAllTimer = null
            kickSkipTargetUntilByAcc.clear()
            return buildVoteTimerJson()
        }
        resetVoteTimerInternal()
        scheduleEmit(16L)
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
        acc.pingTimeoutTimer?.cancel(false)
        acc.pingTimeoutTimer = null
        val wallNow = System.currentTimeMillis()
        if (acc.lastPingSentNano != null && acc.lastPingSentWallMs > 0L && wallNow - acc.lastPingSentWallMs >= 1_500L) {
            synchronized(acc.pingWindow) {
                acc.pingWindow.add(false)
                if (acc.pingWindow.size > 20) acc.pingWindow.removeAt(0)
                val lost = acc.pingWindow.count { !it }
                acc.packetLossPct = kotlin.math.round((lost * 100.0) / acc.pingWindow.size).toInt()
            }
            scheduleEmit(100)
        }
        acc.lastPingSentAt = nowIso()
        acc.lastPingSentNano = System.nanoTime()
        acc.lastPingSentWallMs = wallNow
        val sentSock = acc.udpSocket
        acc.pingTimeoutTimer = scheduler.schedule({
            if (destroyed.get() || accounts[acc.id] !== acc || acc.udpSocket !== sentSock || acc.lastPingSentWallMs != wallNow || acc.lastPingSentNano == null) {
                return@schedule
            }
            synchronized(acc.pingWindow) {
                acc.pingWindow.add(false)
                if (acc.pingWindow.size > 20) acc.pingWindow.removeAt(0)
                val lost = acc.pingWindow.count { !it }
                acc.packetLossPct = kotlin.math.round((lost * 100.0) / acc.pingWindow.size).toInt()
            }
            acc.lastPingSentNano = null
            acc.lastPingSentWallMs = 0L
            scheduleEmit(100)
        }, 1_500L, TimeUnit.MILLISECONDS)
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

    private fun pickNonBlankString(vararg vals: String?): String {
        for (v in vals) {
            if (!v.isNullOrBlank()) return v.trim()
        }
        return ""
    }

    private fun roomsLooselyMatch(a: String, b: String): Boolean {
        val na = a.trim().lowercase(Locale.US)
        val nb = b.trim().lowercase(Locale.US)
        if (na.isEmpty() || nb.isEmpty()) return false
        if (na == nb) return true
        val ca = na.replace(Regex("[^a-z0-9]"), "")
        val cb = nb.replace(Regex("[^a-z0-9]"), "")
        if (ca.isEmpty() || cb.isEmpty()) return false
        return ca == cb
    }

    private fun findMatchingJoinedRoom(acc: InternalAccount, roomId: String): String? {
        val req = roomId.trim()
        if (req.isEmpty()) return null
        val reqLower = req.lowercase(Locale.US)
        val canonical = canonicalRoomNames[reqLower]
        val candidates = ArrayList<String>()
        val active = acc.activeRoom?.trim()
        if (!active.isNullOrEmpty()) candidates.add(active)
        for (r in acc.joinedRooms) {
            val clean = r.trim()
            if (clean.isNotEmpty()) candidates.add(clean)
        }
        for (c in candidates) {
            if (c.lowercase(Locale.US) == reqLower) return c
            if (canonical != null && c.lowercase(Locale.US) == canonical.lowercase(Locale.US)) return c
        }
        for (c in candidates) {
            if (roomsLooselyMatch(c, req)) return c
            if (canonical != null && roomsLooselyMatch(c, canonical)) return c
        }
        return null
    }

    private fun resolveCanonicalRoom(roomId: String): String {
        val clean = roomId.trim()
        return canonicalRoomNames[clean.lowercase(Locale.US)] ?: clean
    }

    private fun buildRoomIdWireCandidates(roomIdRaw: String, extraAliasRoomId: String = ""): List<String> {
        val requested = roomIdRaw.trim()
        val alias = extraAliasRoomId.trim()
        if (requested.isEmpty() && alias.isEmpty()) return emptyList()
        val candidates = ArrayList<String>()
        fun pushUnique(valRaw: String) {
            val clean = valRaw.trim()
            if (clean.isNotEmpty() && !candidates.contains(clean)) {
                candidates.add(clean)
            }
        }
        fun pushVariants(seedRaw: String) {
            val clean = seedRaw.trim()
            if (clean.isEmpty()) return
            pushUnique(clean)
            val lower = clean.lowercase(Locale.US)
            if (lower != clean) pushUnique(lower)
            if (lower.any { it.isWhitespace() }) {
                pushUnique(lower.replace(Regex("\\s+"), "-"))
                pushUnique(lower.replace(Regex("\\s+"), "_"))
                pushUnique(lower.replace(Regex("\\s+"), ""))
            }
        }
        if (requested.isNotEmpty()) {
            canonicalRoomNames[requested.lowercase(Locale.US)]?.let { pushVariants(it) }
        }
        if (alias.isNotEmpty()) {
            canonicalRoomNames[alias.lowercase(Locale.US)]?.let { pushVariants(it) }
        }
        if (requested.isNotEmpty()) pushVariants(requested)
        if (alias.isNotEmpty() && alias != requested) pushVariants(alias)
        return candidates
    }

    private fun extractCanonicalRoomFromRest(body: JSONObject, fallbackRoomId: String): Pair<String, String> {
        val dataObj = body.optJSONObject("data")
        val roomObj = dataObj?.optJSONObject("room")
        val serverRoomId = pickNonBlankString(
            dataObj?.optString("roomId"),
            dataObj?.optString("room_id"),
            dataObj?.optString("slug"),
            roomObj?.optString("roomId"),
            roomObj?.optString("room_id"),
            roomObj?.optString("slug"),
            roomObj?.optString("id"),
            body.optString("roomId"),
            body.optString("room_id"),
            body.optString("slug")
        )
        val serverRoomName = pickNonBlankString(
            dataObj?.optString("roomName"),
            dataObj?.optString("room_name"),
            dataObj?.optString("name"),
            roomObj?.optString("roomName"),
            roomObj?.optString("room_name"),
            roomObj?.optString("name"),
            fallbackRoomId
        )
        return Pair(
            serverRoomId.ifBlank { fallbackRoomId },
            serverRoomName.ifBlank { fallbackRoomId }
        )
    }

    private fun recordAccountJoinedRoom(
        acc: InternalAccount,
        roomIdRaw: String,
        aliasRoomId: String = "",
        resolvePending: Boolean = false,
        checkLeaveCooldown: Boolean = true
    ): Boolean {
        val roomId = roomIdRaw.trim()
        if (roomId.isEmpty()) return false
        if (checkLeaveCooldown) {
            val nowMs = System.currentTimeMillis()
            var leftUntil = acc.leftCooldownUntilByRoom[roomId.lowercase(Locale.US)] ?: 0L
            if (leftUntil <= nowMs) {
                for ((leftKey, until) in acc.leftCooldownUntilByRoom) {
                    if (until > nowMs && roomsLooselyMatch(leftKey, roomId)) {
                        leftUntil = until
                        break
                    }
                }
            }
            if (nowMs < leftUntil) return false
        }
        val pendingSnapshot = acc.pendingJoinRoom
        val isPendingMatch = pendingSnapshot != null && (
            roomsLooselyMatch(pendingSnapshot, roomId) ||
                (aliasRoomId.isNotBlank() && roomsLooselyMatch(pendingSnapshot, aliasRoomId)) ||
                acc.joinedRooms.isEmpty()
            )
        canonicalRoomNames[roomId.lowercase(Locale.US)] = roomId
        if (aliasRoomId.isNotBlank()) {
            canonicalRoomNames[aliasRoomId.trim().lowercase(Locale.US)] = roomId
        }
        if (isPendingMatch && pendingSnapshot != null) {
            canonicalRoomNames[pendingSnapshot.lowercase(Locale.US)] = roomId
        }
        for (desired in acc.desiredRooms.toList()) {
            if (roomsLooselyMatch(desired, roomId) || (aliasRoomId.isNotBlank() && roomsLooselyMatch(desired, aliasRoomId))) {
                canonicalRoomNames[desired.lowercase(Locale.US)] = roomId
            }
        }
        acc.joinedRooms.removeIf { it != roomId && roomsLooselyMatch(it, roomId) }
        val prevActive = acc.activeRoom?.trim().orEmpty()
        acc.joinedRooms.add(roomId)
        acc.desiredRooms.add(roomId)
        if (prevActive.isEmpty() || prevActive != roomId) {
            acc.activeRoom = roomId
            acc.cachedRoutingToken = null
            if (acc.udpSessionId != 0L && acc.sessionKey != null) {
                getOrCreateRoutingToken(acc, roomId, forceRefresh = true)
            }
        }
        if (resolvePending && isPendingMatch) {
            resolvePendingJoin(acc, roomId, true, allowEmptyJoinedMatch = true)
        }
        return true
    }

    private fun isAccPresentInRoster(acc: InternalAccount, users: Set<String>?): Boolean {
        if (users == null || users.isEmpty()) return false
        if (acc.username.lowercase(Locale.US) in users) return true
        val uid = acc.userId.trim().lowercase(Locale.US)
        return uid.isNotEmpty() && uid in users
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

    private fun resolvePendingJoin(acc: InternalAccount, roomId: String, ok: Boolean, allowEmptyJoinedMatch: Boolean = false) {
        val cb: (Boolean) -> Unit
        synchronized(acc.joinLock) {
            val currentCb = acc.pendingJoinCallback ?: return
            val pending = acc.pendingJoinRoom ?: ""
            if (pending.isEmpty() || roomsLooselyMatch(pending, roomId) || allowEmptyJoinedMatch) {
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
        acc.leaveDelayTimer?.cancel(false)
        acc.leaveDelayTimer = null
        acc.desiredRooms.add(roomId)
        acc.leftCooldownUntilByRoom.keys.filter { roomsLooselyMatch(it, roomId) }
            .forEach { acc.leftCooldownUntilByRoom.remove(it) }
        val body = MigPyProtocol.encodeRoomRefBody(roomId)
        if (waitMs <= 0L) {
            acc.joinGeneration.incrementAndGet()
            return sendAuthenticatedFrame(
                acc,
                MigPyProtocol.OP_JOIN,
                21,
                body,
                true,
                roomId,
                "OP_JOIN",
                floodRunning,
                forceRefreshRoutingToken = true
            )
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
                resolvePendingJoin(acc, roomId, false, allowEmptyJoinedMatch = true)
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
            sendAuthenticatedFrame(
                acc,
                MigPyProtocol.OP_JOIN,
                21,
                body,
                true,
                roomId,
                "OP_JOIN",
                floodRunning,
                forceRefreshRoutingToken = true
            )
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
        return okRef.get() || findMatchingJoinedRoom(acc, roomId) != null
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
        clearWingchunTrigger()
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
        val expectedGenByAcc = ConcurrentHashMap<String, Long>()
        var sentAnyOldLeave = false
        for (acc in ready) {
            acc.leaveDelayTimer?.cancel(false)
            acc.leaveDelayTimer = null
            val gen = acc.joinGeneration.incrementAndGet()
            expectedGenByAcc[acc.id] = gen
            cancelAccountPendingJoin(acc, false)

            // Leave old non-matching rooms when switching rooms
            val oldRooms = (acc.joinedRooms.toList() + acc.desiredRooms.toList() + listOfNotNull(acc.activeRoom))
                .map { it.trim() }
                .filter { it.isNotEmpty() && !roomsLooselyMatch(it, clean) }
                .distinctBy { it.lowercase(Locale.US) }
            for (oldRoom in oldRooms) {
                acc.leftCooldownUntilByRoom[oldRoom.lowercase(Locale.US)] = cooldownUntil
                sentAnyOldLeave = true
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
            val currentActive = acc.activeRoom
            if (currentActive != null && !roomsLooselyMatch(currentActive, clean)) {
                acc.activeRoom = acc.joinedRooms.firstOrNull()
                acc.cachedRoutingToken = null
            }
            acc.leftCooldownUntilByRoom.keys.filter { roomsLooselyMatch(it, clean) }
                .forEach { acc.leftCooldownUntilByRoom.remove(it) }
            acc.desiredRooms.add(clean)
        }
        emitNow()
        if (sentAnyOldLeave) {
            sleepQuiet(60L)
        }

        val joinStartMs = System.currentTimeMillis()
        val joinCandidatesBase = buildRoomIdWireCandidates(clean)
        val joinPaceMs = if (ready.size > 1) 60L else 0L

        // Wave 1: Gently paced OP_JOIN across ready sockets with OP_ROOM_STATE wait + retry
        val wave1Latch = java.util.concurrent.CountDownLatch(ready.size)
        for ((idx, acc) in ready.withIndex()) {
            val expectedGen = expectedGenByAcc[acc.id]
            if (expectedGen == null) {
                wave1Latch.countDown()
                continue
            }
            val staggerMs = idx * joinPaceMs
            workerExecutor.execute {
                try {
                    if (staggerMs > 0L) sleepQuiet(staggerMs)
                    var firstAttemptRoom = ""
                    for (attempt in 1..2) {
                        if (destroyed.get() || acc.joinGeneration.get() != expectedGen || acc.phase != "ready") break
                        if (acc.desiredRooms.none { roomsLooselyMatch(it, clean) }) break
                        if (findMatchingJoinedRoom(acc, clean) != null) break
                        val resolvedNow = resolveCanonicalRoom(clean)
                        val attemptRoom = if (attempt == 1) {
                            resolvedNow.ifBlank { joinCandidatesBase.firstOrNull() ?: clean }
                        } else {
                            joinCandidatesBase.firstOrNull { it != firstAttemptRoom && it != resolvedNow }
                                ?: joinCandidatesBase.firstOrNull { it != firstAttemptRoom }
                                ?: resolvedNow.ifBlank { clean }
                        }
                        if (attempt == 1) firstAttemptRoom = attemptRoom
                        val ok = joinRoomInternal(acc, attemptRoom, if (attempt == 1) 2200L else 2600L)
                        if (ok || findMatchingJoinedRoom(acc, clean) != null) break
                        if (attempt < 2) {
                            val errText = acc.lastError.orEmpty()
                            val isRateErr = (acc.lastErrorAtMs ?: 0L) >= joinStartMs &&
                                Regex("rate|too many|slow down|cooldown|429", RegexOption.IGNORE_CASE).containsMatchIn(errText)
                            val retryWait = if (isRateErr) 700L + (idx % 5) * 60L else 200L + (idx % 5) * 40L
                            sleepQuiet(retryWait)
                        }
                    }
                } finally {
                    wave1Latch.countDown()
                }
            }
        }
        try { wave1Latch.await(8500L, TimeUnit.MILLISECONDS) } catch (_: InterruptedException) {}

        // Wave 2: Verify via REST roster & retry unconfirmed sockets
        val missingAfterWave1 = ready.filter { acc ->
            acc.joinGeneration.get() == expectedGenByAcc[acc.id] &&
                acc.phase == "ready" &&
                findMatchingJoinedRoom(acc, clean) == null
        }
        if (!destroyed.get() && missingAfterWave1.isNotEmpty()) {
            for (pass in 0 until 2) {
                val verifyRoomId = resolveCanonicalRoom(clean)
                val verifyRes = fetchRoomUsersSilent(verifyRoomId, clean)
                val canonicalVerifyRoom = verifyRes.roomId.ifBlank { verifyRoomId }
                if (canonicalVerifyRoom.isNotBlank()) {
                    canonicalRoomNames[clean.lowercase(Locale.US)] = canonicalVerifyRoom
                    canonicalRoomNames[canonicalVerifyRoom.lowercase(Locale.US)] = canonicalVerifyRoom
                }
                val currentReady = getSortedReadyAccounts().filter { acc ->
                    acc.desiredRooms.any { roomsLooselyMatch(it, canonicalVerifyRoom) || roomsLooselyMatch(it, clean) }
                }
                val presentUsers = verifyRes.users
                if (presentUsers != null) {
                    for (acc in currentReady) {
                        if (isAccPresentInRoster(acc, presentUsers)) {
                            recordAccountJoinedRoom(acc, canonicalVerifyRoom, aliasRoomId = clean, resolvePending = true)
                        }
                    }
                }
                val missing = currentReady.filter { acc ->
                    findMatchingJoinedRoom(acc, clean) == null && !isAccPresentInRoster(acc, presentUsers)
                }
                if (missing.isEmpty()) break

                val retryCandidates = buildRoomIdWireCandidates(canonicalVerifyRoom.ifBlank { clean }, clean)
                val retryRoom = if (pass == 0) {
                    canonicalVerifyRoom.ifBlank { retryCandidates.firstOrNull() ?: clean }
                } else {
                    retryCandidates.firstOrNull { it != canonicalVerifyRoom }
                        ?: joinCandidatesBase.firstOrNull { it != canonicalVerifyRoom }
                        ?: canonicalVerifyRoom.ifBlank { clean }
                }
                val retryLatch = java.util.concurrent.CountDownLatch(missing.size)
                for ((i, acc) in missing.withIndex()) {
                    val gen = acc.joinGeneration.get()
                    val staggerMs = i * 100L
                    workerExecutor.execute {
                        try {
                            if (staggerMs > 0L) sleepQuiet(staggerMs)
                            if (destroyed.get() || acc.joinGeneration.get() != gen) return@execute
                            if (findMatchingJoinedRoom(acc, clean) == null) {
                                joinRoomInternal(acc, retryRoom, 2400L)
                            }
                        } finally {
                            retryLatch.countDown()
                        }
                    }
                }
                try { retryLatch.await(5500L, TimeUnit.MILLISECONDS) } catch (_: InterruptedException) {}
            }

            if (!destroyed.get()) {
                sleepQuiet(200L)
                val finalVerifyRoom = resolveCanonicalRoom(clean)
                val finalVerifyRes = fetchRoomUsersSilent(finalVerifyRoom, clean)
                val finalUsers = finalVerifyRes.users
                if (finalUsers != null) {
                    val canonicalFinalRoom = finalVerifyRes.roomId.ifBlank { finalVerifyRoom }
                    for (acc in getSortedReadyAccounts()) {
                        val wants = acc.desiredRooms.any { roomsLooselyMatch(it, canonicalFinalRoom) || roomsLooselyMatch(it, clean) }
                        if (wants && isAccPresentInRoster(acc, finalUsers)) {
                            recordAccountJoinedRoom(acc, canonicalFinalRoom, aliasRoomId = clean, resolvePending = true)
                        }
                    }
                }
            }
        }

        val finalReady = getSortedReadyAccounts()
        var joined = 0
        for (acc in finalReady) {
            val matchedJoined = findMatchingJoinedRoom(acc, clean)
            if (matchedJoined != null) {
                joined++
                val active = acc.activeRoom
                if (active.isNullOrEmpty() || active != matchedJoined) {
                    acc.activeRoom = matchedJoined
                    acc.cachedRoutingToken = null
                    getOrCreateRoutingToken(acc, matchedJoined, forceRefresh = true)
                }
            }
        }
        emitNow()
        return JSONObject()
            .put("joined", joined)
            .put("joinedCount", joined)
            .put("totalReady", finalReady.size)
            .put("total", finalReady.size)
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
        if (!skipEmit) scheduleEmit(16L)
    }

    fun leaveRoomAll(roomId: String): JSONObject {
        val clean = roomId.trim()
        val roomLower = clean.lowercase(Locale.US)
        cancelVoteKick.set(true)
        voteKickRunId.incrementAndGet()
        vkRunning = false

        val targets = accounts.values.sortedWith(
            compareBy({ it.slotIndex ?: Int.MAX_VALUE }, { it.username.lowercase(Locale.US) })
        )
        if (targets.isEmpty()) {
            val hadDuelState = rooms.isNotEmpty() || vkTargets.isNotEmpty() || kickedTargets.isNotEmpty() || vkRunning || vkSent > 0
            if (hadDuelState) {
                resetDuelState(clearAllRooms = true, roomIdLower = roomLower)
                scheduleEmit(16L)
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
            rooms.keys.forEach {
                if (it.isNotBlank() && (clean.isEmpty() || roomsLooselyMatch(it, clean))) {
                    roomsToLeave.add(it)
                }
            }

            cancelAccountPendingJoin(acc, false)
            acc.joinedRooms.clear()
            acc.desiredRooms.clear()
            acc.activeRoom = null
            acc.cachedRoutingToken = null
            val canonicalRooms = LinkedHashMap<String, String>()
            for (r in roomsToLeave) {
                acc.leftCooldownUntilByRoom[r.lowercase(Locale.US)] = cooldownUntil
                allRoomNames.add(r)
                val resolved = resolveCanonicalRoom(r)
                if (resolved.isNotEmpty()) {
                    val key = resolved.lowercase(Locale.US)
                    if (!canonicalRooms.containsKey(key)) {
                        canonicalRooms[key] = resolved
                    }
                }
            }
            if (acc.phase == "ready" && acc.udpSocket != null && acc.udpSessionId != 0L && acc.sessionKey != null) {
                for (resolved in canonicalRooms.values) {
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
        scheduleEmit(16L)
        return JSONObject()
            .put("remaining", 0)
            .put("totalReady", readyCount)
            .put("leftCount", sent)
            .put("total", readyCount)
    }

    private data class RestRoomVerifyResult(
        val users: Set<String>?,
        val roomId: String,
        val roomName: String,
        val details: JSONObject?,
        val error: String?,
        val status: String
    )

    private fun fetchRoomUsersSilent(rawRoomId: String, extraAliasRoomId: String = ""): RestRoomVerifyResult {
        val requested = rawRoomId.trim()
        if (requested.isEmpty()) {
            return RestRoomVerifyResult(null, "", "", null, "Nama ROOM wajib diisi.", "invalid")
        }
        val authAcc = accounts.values.firstOrNull { !it.token.isNullOrBlank() }
            ?: guardAccount?.takeIf { !it.token.isNullOrBlank() }
            ?: return RestRoomVerifyResult(null, requested, requested, null, "Login minimal 1 akun terlebih dahulu untuk mengambil LIST USER.", "no_auth")
        val authToken = authAcc.token ?: return RestRoomVerifyResult(null, requested, requested, null, "Token akun tidak tersedia.", "no_auth")

        val candidates = buildRoomIdWireCandidates(requested, extraAliasRoomId)
        var lastError = "Gagal mengambil daftar user room \"$requested\"."
        var lastStatus = "error"
        for (wire in candidates) {
            val encoded = URLEncoder.encode(wire, "UTF-8").replace("+", "%20")
            val rb = Request.Builder().url("$restBaseUrl/v1/rooms/$encoded/users").get()
            applyAuthHeaders(rb, authToken, authAcc.tokenType, authAcc.loginCookies, authAcc.loginHeaders)
            try {
                httpClient.newCall(rb.build()).execute().use { resp ->
                    val raw = resp.body?.string().orEmpty()
                    val body = try { JSONObject(raw) } catch (_: Throwable) { JSONObject() }
                    if (!resp.isSuccessful) {
                        val d = body.optJSONObject("data")
                        lastError = d?.optString("message")?.ifBlank { null } ?: "Gagal mengambil daftar user (${resp.code})"
                        lastStatus = "http_${resp.code}"
                        return@use
                    }
                    val dataObj = body.optJSONObject("data")
                    val canonicalPair = extractCanonicalRoomFromRest(body, wire)
                    val serverRoomId = canonicalPair.first
                    val serverRoomName = canonicalPair.second.ifBlank { requested }
                    canonicalRoomNames[requested.lowercase(Locale.US)] = serverRoomId
                    if (extraAliasRoomId.isNotBlank()) {
                        canonicalRoomNames[extraAliasRoomId.trim().lowercase(Locale.US)] = serverRoomId
                    }
                    canonicalRoomNames[serverRoomId.lowercase(Locale.US)] = serverRoomId
                    if (serverRoomName.isNotBlank()) {
                        canonicalRoomNames[serverRoomName.lowercase(Locale.US)] = serverRoomId
                    }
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
                    rooms.keys.filter { it != serverRoomId && (roomsLooselyMatch(it, serverRoomId) || roomsLooselyMatch(it, requested)) }
                        .forEach { rooms.remove(it) }
                    rooms[serverRoomId] = details
                    // Sync joined state for accounts already confirmed present in the room roster
                    for (acc in getSortedReadyAccounts()) {
                        val wants = acc.desiredRooms.any {
                            roomsLooselyMatch(it, serverRoomId) || roomsLooselyMatch(it, serverRoomName) || roomsLooselyMatch(it, requested)
                        }
                        if (wants && isAccPresentInRoster(acc, seen)) {
                            recordAccountJoinedRoom(acc, serverRoomId, aliasRoomId = requested, resolvePending = true)
                        }
                    }
                    return RestRoomVerifyResult(seen, serverRoomId, serverRoomName, details, null, "ok")
                }
            } catch (err: Throwable) {
                lastError = err.message ?: lastError
                lastStatus = "network_error"
            }
        }
        return RestRoomVerifyResult(null, requested, requested, null, lastError, lastStatus)
    }

    fun fetchRoomUsers(rawRoomId: String): JSONObject {
        val res = fetchRoomUsersSilent(rawRoomId)
        val details = res.details ?: throw IllegalStateException(res.error ?: "Gagal mengambil daftar user room \"$rawRoomId\".")
        emitNow()
        return details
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

    private val kickBodyCache = ConcurrentHashMap<String, ByteArray>()

    private fun sendKickCommand(acc: InternalAccount, roomId: String, target: String, reason: String?, skipLog: Boolean = false): Boolean {
        val cleanTarget = target.trim()
        if (cleanTarget.isEmpty() || isTargetKicked(cleanTarget)) {
            return false
        }
        val resolvedRoom = findMatchingJoinedRoom(acc, roomId) ?: resolveCanonicalRoom(roomId)
        val cacheKey = "$resolvedRoom\u0000${acc.username}\u0000$cleanTarget\u0000${reason ?: ""}"
        var body = kickBodyCache[cacheKey]
        if (body == null) {
            body = MigPyProtocol.encodeKickCommandBody(resolvedRoom, cleanTarget, acc.username, reason)
            if (kickBodyCache.size > 128) kickBodyCache.clear()
            kickBodyCache[cacheKey] = body
        }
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
                vkTimerKickAllMs = v.coerceIn(0L, 5000L)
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
            if (patch.has("delayMs")) {
                vkDelayMs = 0.0
            }
            if (patch.has("loopCount")) vkLoopCount = patch.optInt("loopCount", vkLoopCount).coerceIn(1, 5000)
            if (patch.has("targetOrder")) {
                val o = patch.optString("targetOrder", vkTargetOrder)
                if (o == "ascending" || o == "descending" || o == "random") vkTargetOrder = o
            }
            if (patch.has("kickMethod")) {
                val m = patch.optString("kickMethod", vkKickMethod).trim().lowercase(Locale.US)
                vkKickMethod = if (m == "wingchun") "wingchun" else "rotary"
                if (vkKickMethod != "wingchun") {
                    clearWingchunTrigger()
                }
            }
            if (patch.has("delayWingchunMs")) {
                val v = patch.optLong("delayWingchunMs", vkDelayWingchunMs)
                vkDelayWingchunMs = v.coerceIn(0L, 600_000L)
            }
            if (patch.has("targets")) {
                val rawList = jsonStringArrayToList(patch.optJSONArray("targets"))
                val seen = HashSet<String>()
                val filtered = mutableListOf<String>()
                for (t in rawList) {
                    val clean = t.trim()
                    val lower = clean.lowercase(Locale.US)
                    if (clean.isEmpty() || !seen.add(lower) || lower in kickedTargets) continue
                    filtered.add(clean)
                }
                vkTargets = filtered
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
            if (patch.has("autoDelay")) vkAutoDelay = patch.optBoolean("autoDelay", vkAutoDelay)
        }
        emitNow()
        return buildVoteKickConfigJson()
    }

    private fun getSortedReadyAccounts(): List<InternalAccount> {
        return accounts.values
            .filter { it.phase == "ready" && it.udpSocket != null && it.sessionKey != null }
            .sortedWith(compareBy({ it.slotIndex ?: Int.MAX_VALUE }, { it.username.lowercase(Locale.US) }))
    }

    fun markTargetKicked(username: String, roomId: String? = null, confirmed: Boolean = true) {
        if (!confirmed) return
        val clean = username.trim()
        if (clean.isEmpty()) return
        val lower = clean.lowercase(Locale.US)
        val guardLower = guardAccount?.username?.trim()?.lowercase(Locale.US).orEmpty()
        if (guardLower.isNotEmpty() && lower == guardLower) return
        val isOwnTroop = accounts.values.any { it.username.equals(clean, true) }

        val incomingLower = (roomId ?: "").trim().lowercase(Locale.US)
        val isGenericRoom = incomingLower.isEmpty() || incomingLower in setOf("unknown", "system", "room")
        val duelRoomLower = vkRoomId.trim().lowercase(Locale.US)
        val roomMatchesDuel = isGenericRoom || duelRoomLower.isEmpty() || roomsLooselyMatch(incomingLower, duelRoomLower)
        val guardRoomLower = (guardAccount?.activeRoom ?: guardRoomId).trim().lowercase(Locale.US)
        val roomMatchesGuard = isGenericRoom || guardRoomLower.isEmpty() || roomsLooselyMatch(incomingLower, guardRoomLower)

        var movedToGuardFilter = false
        if (guardAccount != null && roomMatchesGuard) {
            val gMatch = guardTargets.firstOrNull { it.equals(clean, true) }
            if (gMatch != null) {
                guardTargets = guardTargets.filterNot { it.equals(gMatch, true) }
                if (guardFilters.none { it.equals(gMatch, true) }) {
                    guardFilters = guardFilters + gMatch
                }
                movedToGuardFilter = true
            }
        }

        var changed = movedToGuardFilter
        if (!isOwnTroop && (roomMatchesDuel || movedToGuardFilter)) {
            if (kickedTargets.add(lower)) {
                kickedTargetsOrdered.add(clean)
                changed = true
            }
            val nextTargets = vkTargets.filterNot { it.trim().equals(clean, true) }
            if (nextTargets.size != vkTargets.size) {
                vkTargets = nextTargets
                changed = true
            }
            if (!roomId.isNullOrBlank()) {
                for (details in rooms.values) {
                    val rid = details.optString("roomId")
                    val rname = details.optString("roomName")
                    if (roomsLooselyMatch(rid, roomId) || (rname.isNotBlank() && roomsLooselyMatch(rname, roomId))) {
                        val arr = details.optJSONArray("users") ?: continue
                        val kept = JSONArray()
                        for (i in 0 until arr.length()) {
                            val obj = arr.optJSONObject(i) ?: continue
                            if (!obj.optString("username").equals(clean, true)) kept.put(obj)
                        }
                        if (kept.length() != arr.length()) details.put("users", kept)
                    }
                }
            }
        }
        if (changed && !roomId.isNullOrBlank()) {
            addRoomEvent(roomId, "kicked", clean, "$clean telah dikeluarkan.", "system")
        }
        if (changed) {
            scheduleEmit(25L)
        }
    }

    private fun clearKickedForReenteredUser(usernameRaw: String, roomId: String?): Boolean {
        val clean = usernameRaw.trim()
        if (clean.isEmpty()) return false
        val lower = clean.lowercase(Locale.US)
        val incomingLower = (roomId ?: "").trim().lowercase(Locale.US)
        val duelRoomLower = vkRoomId.trim().lowercase(Locale.US)
        val roomMatchesDuel = incomingLower.isEmpty() || duelRoomLower.isEmpty() ||
            incomingLower in setOf("unknown", "system", "room") ||
            roomsLooselyMatch(incomingLower, duelRoomLower)
        if (!roomMatchesDuel) return false
        val removed = kickedTargets.remove(lower)
        kickedTargetsOrdered.removeIf { it.lowercase(Locale.US) == lower }
        if (removed) scheduleEmit(25L)
        return removed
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

    private fun compareNaturalUsername(a: String, b: String): Int {
        val la = a.lowercase(Locale.US)
        val lb = b.lowercase(Locale.US)
        var ia = 0
        var ib = 0
        while (ia < la.length && ib < lb.length) {
            val ca = la[ia]
            val cb = lb[ib]
            if (ca.isDigit() && cb.isDigit()) {
                val sa = ia
                while (ia < la.length && la[ia].isDigit()) ia++
                val sb = ib
                while (ib < lb.length && lb[ib].isDigit()) ib++
                val na = la.substring(sa, ia).trimStart('0')
                val nb = lb.substring(sb, ib).trimStart('0')
                if (na.length != nb.length) return na.length - nb.length
                val cmp = na.compareTo(nb)
                if (cmp != 0) return cmp
                // Tie-break by raw digit length if equal numeric value
                val rawCmp = (ia - sa) - (ib - sb)
                if (rawCmp != 0) return rawCmp
            } else {
                if (ca != cb) return ca - cb
                ia++
                ib++
            }
        }
        val lenCmp = la.length - lb.length
        if (lenCmp != 0) return lenCmp
        return a.compareTo(b)
    }

    private fun orderTargets(list: List<String>, order: String): List<String> = when (order) {
        "descending" -> list.sortedWith { a, b -> compareNaturalUsername(b, a) }
        "random" -> list.shuffled()
        else -> list.sortedWith { a, b -> compareNaturalUsername(a, b) }
    }

    private fun collectEligibleKickTargets(roomId: String): List<String> {
        val whitelistSet = vkWhitelist.map { it.lowercase(Locale.US) }.toSet()
        val selfSet = accounts.values.map { it.username.lowercase(Locale.US) }.toSet()
        val seen = HashSet<String>()
        val out = mutableListOf<String>()
        for (rawT in vkTargets) {
            val clean = rawT.trim()
            val lower = clean.lowercase(Locale.US)
            if (clean.isEmpty() || lower in whitelistSet || !seen.add(lower)) continue
            if (lower in selfSet) {
                if (vkSuicideEnabled) out.add(clean)
                continue
            }
            out.add(clean)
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

    private fun splitKickAccountsForRoom(roomId: String): Pair<MutableList<InternalAccount>, MutableList<InternalAccount>> {
        val ready = getSortedReadyAccounts()
        val inRoom = mutableListOf<InternalAccount>()
        val fallback = mutableListOf<InternalAccount>()
        for (acc in ready) {
            if (findMatchingJoinedRoom(acc, roomId) != null) {
                inRoom.add(acc)
            } else {
                fallback.add(acc)
            }
        }
        return Pair(inRoom, fallback)
    }

    private fun isTargetKicked(target: String): Boolean {
        val clean = target.trim().lowercase(Locale.US)
        return clean.isNotEmpty() && clean in kickedTargets
    }

    private fun executeVoteKickInternal(
        roomId: String,
        myRunId: Long,
        skipWhenEmpty: Boolean = false,
        skipStartDelay: Boolean = false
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
        val rawInitial = eligibleInitial.filter { !isTargetKicked(it) }
        if (rawInitial.isEmpty()) {
            if (skipWhenEmpty) {
                vkLastResult = "Auto KickAll dilewati: semua target yang dipilih sudah ditandai KICKED."
                scheduleEmit(40L)
                return 0
            }
            throw IllegalStateException("Semua target yang dipilih sudah ditandai KICKED.")
        }

        val startDelayMs = if (skipStartDelay) 0L else vkTimerKickAllMs.coerceAtLeast(0L)
        if (startDelayMs > 0L) {
            vkCurrentLoop = 0
            val modeTag = if (vkKickMethod == "wingchun") "WINGCHUN" else "ROTARY"
            vkLastResult = "Menunggu timer ${startDelayMs}ms sebelum $modeTag (${if (vkAutoKickLoop) "AUTO" else "$vkLoopCount loop"})..."
            scheduleEmit(25L)
            val endWait = System.currentTimeMillis() + startDelayMs
            while (!destroyed.get() && !cancelVoteKick.get() && voteKickRunId.get() == myRunId) {
                val left = endWait - System.currentTimeMillis()
                if (left <= 0L) break
                sleepQuiet(min(left, 25L))
            }
        }

        var localSent = 0
        var allCompletedByKick = false
        var abortedNoSockets = false
        adaptiveWavePenaltyMs = 0
        adaptiveThrottleHitsInLoop.set(0)
        for (acc in accounts.values) {
            acc.lastKickTargetAmbiguousUntilMs = 0L
        }
        kickCooldownUntilByAcc.clear()
        kickThrottleStreakByAcc.clear()
        kickThrottleAccIdsInBurst.clear()
        kickSkipTargetUntilByAcc.clear()
        var lastAutoDelayMs = 0.0
        var cleanBurstStreak = 0
        var learnedFloorMs = 0
        var floorHoldBursts = 0
        val suicidedInRun = HashSet<String>()
        val roomKey = roomId.lowercase(Locale.US)

        fun isCancelled(): Boolean = destroyed.get() || cancelVoteKick.get() || voteKickRunId.get() != myRunId

        try {
            var loop = 1
            while (!isCancelled()) {
                val isAuto = vkAutoKickLoop
                val maxLoops = max(1, vkLoopCount)
                if (!isAuto && loop > maxLoops) break

                val liveSelfSet = accounts.values.map { it.username.lowercase(Locale.US) }.toSet()
                val eligible = collectEligibleKickTargets(roomId).filter { !isTargetKicked(it) }
                if (eligible.isEmpty()) {
                    allCompletedByKick = true
                    break
                }

                val split = splitKickAccountsForRoom(roomId)
                val loopInRoom = split.first
                val loopFallback = split.second
                val totalInRoom = loopInRoom.size
                val totalFallback = loopFallback.size
                val totalSockets = totalInRoom + totalFallback
                if (totalSockets == 0) {
                    abortedNoSockets = true
                    break
                }

                val method = vkKickMethod
                val baseOrdered = orderTargets(eligible, vkTargetOrder)
                val suicidePriorityTargets = baseOrdered.filter { it.trim().lowercase(Locale.US) in liveSelfSet }
                val enemyOrderedTargets = baseOrdered.filter { it.trim().lowercase(Locale.US) !in liveSelfSet }
                val orderedTargets = if (suicidePriorityTargets.isNotEmpty()) {
                    suicidePriorityTargets + enemyOrderedTargets
                } else {
                    baseOrdered
                }

                val sockDelay = vkDelaySocketMs
                val targetDelay = vkDelayTargetMs
                val autoDelayActive = vkAutoDelay

                fun computeAutoDelayMs(_activeSockets: List<InternalAccount>): Double {
                    // Aggressive duel mode: 0ms when no room-wide server throttle error is active.
                    return adaptiveWavePenaltyMs.coerceIn(0, 30).toDouble()
                }

                fun updateAdaptivePenalty(activeCount: Int, sendFailCount: Int) {
                    if (autoDelayActive) {
                        val distinctThrottled = kickThrottleAccIdsInBurst.size
                        kickThrottleAccIdsInBurst.clear()
                        val hits = adaptiveThrottleHitsInLoop.getAndSet(0)
                        val sendFailSpike = sendFailCount >= 2 || (activeCount > 0 && sendFailCount >= (activeCount + 1) / 2)
                        val roomWidePressure = distinctThrottled >= 2 || sendFailSpike || (activeCount <= 1 && hits > 0)
                        if (roomWidePressure) {
                            val pressure = max(1, distinctThrottled)
                            val penaltyStep = if (adaptiveWavePenaltyMs == 0) min(2, pressure) else min(6, pressure * 2)
                            adaptiveWavePenaltyMs = min(30, adaptiveWavePenaltyMs + penaltyStep)
                            learnedFloorMs = max(learnedFloorMs, min(20, adaptiveWavePenaltyMs))
                            floorHoldBursts = 6
                            cleanBurstStreak = 0
                        } else if (hits == 0) {
                            if (floorHoldBursts > 0) {
                                floorHoldBursts--
                            } else {
                                cleanBurstStreak++
                                if (adaptiveWavePenaltyMs > 0 && cleanBurstStreak >= 2) {
                                    val decay = max(1, kotlin.math.ceil(adaptiveWavePenaltyMs * 0.5).toInt())
                                    adaptiveWavePenaltyMs = max(0, adaptiveWavePenaltyMs - decay)
                                    learnedFloorMs = min(learnedFloorMs, adaptiveWavePenaltyMs)
                                    cleanBurstStreak = 0
                                }
                            }
                        }
                        lastAutoDelayMs = adaptiveWavePenaltyMs.coerceIn(0, 30).toDouble()
                    } else {
                        adaptiveThrottleHitsInLoop.set(0)
                        kickThrottleAccIdsInBurst.clear()
                        adaptiveWavePenaltyMs = 0
                        cleanBurstStreak = 0
                        learnedFloorMs = 0
                        floorHoldBursts = 0
                    }
                }

                fun countCoolingSockets(nowMs: Long): Int {
                    var c = 0
                    for (until in kickCooldownUntilByAcc.values) {
                        if (until > nowMs) c++
                    }
                    return c
                }

                // Slowest sockets (highest RTT) leave first in wave so packets converge on server
                val leadByAccId = HashMap<String, Int>()
                var maxLead = 0
                var minLead = Int.MAX_VALUE
                for (a in loopInRoom) {
                    val l = max(0, (a.rttAvgMs ?: a.latencyMs ?: 0) / 2 + (a.jitterMs ?: 0))
                    leadByAccId[a.id] = l
                    if (l > maxLead) maxLead = l
                    if (l < minLead) minLead = l
                }
                for (a in loopFallback) {
                    val l = max(0, (a.rttAvgMs ?: a.latencyMs ?: 0) / 2 + (a.jitterMs ?: 0))
                    leadByAccId[a.id] = l
                    if (l > maxLead) maxLead = l
                    if (l < minLead) minLead = l
                }
                if (minLead == Int.MAX_VALUE) minLead = 0
                val hasLatencySpread = (maxLead - minLead) >= 2
                if (hasLatencySpread) {
                    loopInRoom.sortByDescending { leadByAccId[it.id] ?: 0 }
                    loopFallback.sortByDescending { leadByAccId[it.id] ?: 0 }
                }

                fun rotatedSockets(shiftBase: Int): List<InternalAccount> {
                    val out = ArrayList<InternalAccount>(totalSockets)
                    val keepLatencySort = hasLatencySpread && sockDelay <= 0.0
                    if (keepLatencySort || totalInRoom == 0) {
                        out.addAll(loopInRoom)
                    } else {
                        val inShift = ((shiftBase % totalInRoom) + totalInRoom) % totalInRoom
                        for (i in 0 until totalInRoom) {
                            out.add(loopInRoom[(i + inShift) % totalInRoom])
                        }
                    }
                    if (keepLatencySort || totalFallback == 0) {
                        out.addAll(loopFallback)
                    } else {
                        val fbShift = ((shiftBase % totalFallback) + totalFallback) % totalFallback
                        for (i in 0 until totalFallback) {
                            out.add(loopFallback[(i + fbShift) % totalFallback])
                        }
                    }
                    return out
                }

                fun dispatchBurstKick(acc: InternalAccount, target: String): Boolean {
                    val cleanTarget = target.trim()
                    val lowerTarget = cleanTarget.lowercase(Locale.US)
                    if (cleanTarget.isEmpty() || isTargetKicked(cleanTarget)) return false
                    if (acc.username.equals(cleanTarget, true)) return false
                    if (acc.phase != "ready" || acc.udpSocket == null || acc.sessionKey == null) return false
                    val isSuicideTarget = lowerTarget in liveSelfSet
                    var votedSet: MutableSet<String>? = null
                    val nowDispatch = System.currentTimeMillis()
                    if (isSuicideTarget) {
                        if (findMatchingJoinedRoom(acc, roomId) == null) return false
                        votedSet = suicideVotedByKey.getOrPut("$roomKey|$lowerTarget") { ConcurrentHashMap.newKeySet() }
                        if (acc.id in votedSet) return false
                    } else if (autoDelayActive) {
                        val skipUntil = kickSkipTargetUntilByAcc["${acc.id}|$lowerTarget"] ?: 0L
                        if (skipUntil > nowDispatch) return false
                    }
                    if (isTargetKicked(cleanTarget)) return false
                    val prevTarget = acc.lastKickTarget
                    if (!prevTarget.isNullOrBlank() && !prevTarget.equals(cleanTarget, ignoreCase = true) && acc.lastKickTargetAtMs > 0L && nowDispatch - acc.lastKickTargetAtMs < 2500L) {
                        acc.lastKickTargetAmbiguousUntilMs = nowDispatch + 2500L
                    }
                    acc.lastKickTarget = cleanTarget
                    acc.lastKickTargetAtMs = nowDispatch
                    val ok = sendKickCommand(acc, roomId, cleanTarget, "kicked by migsockteam", true)
                    if (isSuicideTarget && ok) {
                        votedSet?.add(acc.id)
                        autoSuicidedByRoom.getOrPut(roomKey) { ConcurrentHashMap.newKeySet() }.add(lowerTarget)
                        suicidedInRun.add(lowerTarget)
                    }
                    vkSent++
                    localSent++
                    if (ok) vkSucceeded++ else vkFailed++
                    return ok
                }

                fun areAllTargetsDone(): Boolean {
                    val refreshed = collectEligibleKickTargets(roomId).filter { !isTargetKicked(it) }
                    val enemies = refreshed.filter { it.lowercase(Locale.US) !in liveSelfSet }
                    if (enemies.isNotEmpty()) return false
                    if (!vkSuicideEnabled || totalInRoom < 2) return true
                    val hasPendingSuicide = refreshed.any { t ->
                        val tl = t.lowercase(Locale.US)
                        if (tl !in liveSelfSet) return@any false
                        val voted = suicideVotedByKey["$roomKey|$tl"]
                        tl !in suicidedInRun || (voted?.size ?: 0) < totalInRoom - 1
                    }
                    return !hasPendingSuicide
                }

                fun fireTargetBurst(target: String, shiftBase: Int): Boolean {
                    if (isCancelled() || isTargetKicked(target)) return false
                    val orderedSocks = rotatedSockets(shiftBase)
                    var sentAny = false
                    var pairSentCount = 0
                    for ((i, acc) in orderedSocks.withIndex()) {
                        if (isCancelled() || isTargetKicked(target)) break
                        val dispatched = dispatchBurstKick(acc, target)
                        if (dispatched) {
                            sentAny = true
                            pairSentCount++
                        }
                        if (dispatched && !autoDelayActive && sockDelay > 0.0 && pairSentCount >= 2 && i < orderedSocks.size - 1 && !isCancelled()) {
                            pairSentCount = 0
                            sleepPreciseMs(sockDelay)
                        }
                    }
                    return sentAny
                }

                vkCurrentLoop = loop
                vkTotalLoops = if (isAuto) 0 else maxLoops
                val methodLabel = if (method == "wingchun") "Wingchun" else "Rotary"
                val liveAutoDelayTag = if (autoDelayActive) {
                    val cooling = countCoolingSockets(System.currentTimeMillis())
                    val parts = mutableListOf("Auto ${lastAutoDelayMs}ms")
                    if (learnedFloorMs > 0) parts.add("floor ${learnedFloorMs}ms")
                    if (cooling > 0) parts.add("${cooling}s cd")
                    " · ${parts.joinToString(" · ")}"
                } else ""
                val liveAdaptiveTag = if (!autoDelayActive && adaptiveWavePenaltyMs > 0) " · Adaptive +${adaptiveWavePenaltyMs}ms" else ""
                vkLastResult = if (isAuto) {
                    "Auto Loop #$loop ($methodLabel$liveAutoDelayTag$liveAdaptiveTag)..."
                } else {
                    "Putaran $loop/$maxLoops ($methodLabel$liveAutoDelayTag$liveAdaptiveTag)..."
                }
                scheduleEmit(if (loop == 1) 25L else 80L)

                // Rotary Round-Robin: keep own-squad Suicide protection first
                        val pendingSuicideWave = suicidePriorityTargets.filter { !isTargetKicked(it) }
                        val pendingEnemyTargets = enemyOrderedTargets.filter { !isTargetKicked(it) }
                        var sentAnyGlobalWave = false

                        for ((sIdx, target) in pendingSuicideWave.withIndex()) {
                            if (isCancelled()) break
                            if (isTargetKicked(target)) continue
                            if (fireTargetBurst(target, loop + sIdx - 1)) {
                                sentAnyGlobalWave = true
                            }
                            if (areAllTargetsDone()) {
                                allCompletedByKick = true
                                break
                            }
                        }

                        class RoundSendTask(
                            val fireAtNs: Long,
                            val socketIdx: Int,
                            val acc: InternalAccount,
                            val target: String
                        )

                        if (method == "wingchun") {
                            // Wingchun mode: socket 1 -> target 1, socket 2 -> target 2, delaySocketMs,
                            // socket 3 -> target 3, socket 4 -> target 4, delaySocketMs, ...
                            val liveEnemy = pendingEnemyTargets.filter { !isTargetKicked(it) }
                            val liveCount = liveEnemy.size
                            if (liveCount > 0) {
                                val orderedSocks = rotatedSockets(loop - 1)
                                if (orderedSocks.isEmpty()) {
                                    if (!sentAnyGlobalWave) abortedNoSockets = true
                                } else {
                                    var pairSentCount = 0
                                    var sentAnyInLoop = false
                                    for ((sIdx, acc) in orderedSocks.withIndex()) {
                                        if (isCancelled() || allCompletedByKick) break
                                        val target = liveEnemy[sIdx % liveCount]
                                        if (isTargetKicked(target)) continue
                                        val dispatched = dispatchBurstKick(acc, target)
                                        if (dispatched) {
                                            pairSentCount++
                                            sentAnyInLoop = true
                                            sentAnyGlobalWave = true
                                        }
                                        if (areAllTargetsDone()) {
                                            allCompletedByKick = true
                                            break
                                        }
                                        if (!autoDelayActive && sockDelay > 0.0 && dispatched && pairSentCount >= 2 && sIdx < orderedSocks.size - 1 && !isCancelled()) {
                                            pairSentCount = 0
                                            sleepPreciseMs(sockDelay)
                                        }
                                    }
                                    scheduleEmit(if (loop == 1) 20L else 65L)
                                    updateAdaptivePenalty(orderedSocks.size, 0)
                                    if (!sentAnyInLoop && !sentAnyGlobalWave && getSortedReadyAccounts().isEmpty()) {
                                        abortedNoSockets = true
                                    }
                                    if (!allCompletedByKick && !abortedNoSockets && !isCancelled()) {
                                        val effectiveGapMs = if (autoDelayActive) {
                                            computeAutoDelayMs(orderedSocks).also { lastAutoDelayMs = it }
                                        } else {
                                            targetDelay
                                        }
                                        if (effectiveGapMs > 0.0) {
                                            sleepPreciseMs(effectiveGapMs)
                                        }
                                    }
                                }
                            } else if (!sentAnyGlobalWave) {
                                allCompletedByKick = true
                            }
                        } else {
                            // Rotary Round-Robin: rotate target start index each loop and socket start slot
                            // each target, while converging ALL ready sockets on the active target.
                            val enemyCount = pendingEnemyTargets.size
                            for (roundIdx in 0 until enemyCount) {
                                if (isCancelled() || allCompletedByKick) break
                                val target = pendingEnemyTargets[roundIdx]
                                if (isTargetKicked(target)) continue

                                val orderedSocks = rotatedSockets(loop + roundIdx - 1)
                                if (orderedSocks.isEmpty()) {
                                    if (!sentAnyGlobalWave) abortedNoSockets = true
                                    break
                                }

                                var sentAnyInRound = false
                                var sendFailInRound = 0
                                val roundStartNs = System.nanoTime()
                                val sockDelayNs = if (!autoDelayActive && sockDelay > 0.0) (sockDelay * 1_000_000.0).toLong() else 0L
                                val tasks = ArrayList<RoundSendTask>(orderedSocks.size)

                                for ((sIdx, acc) in orderedSocks.withIndex()) {
                                    val offsetNs = if (!autoDelayActive && sockDelay > 0.0) (sIdx / 2) * sockDelayNs else 0L
                                    tasks.add(RoundSendTask(roundStartNs + offsetNs, sIdx, acc, target))
                                }
                                tasks.sortWith(compareBy<RoundSendTask> { it.fireAtNs }.thenBy { it.socketIdx })

                                val roundNowMs = System.currentTimeMillis()
                                var deferredTask: RoundSendTask? = null
                                var soonestCooldown = Long.MAX_VALUE
                                for (task in tasks) {
                                    if (isCancelled() || allCompletedByKick) break
                                    if (isTargetKicked(task.target)) continue
                                    if (autoDelayActive) {
                                        val cdUntil = kickCooldownUntilByAcc[task.acc.id] ?: 0L
                                        if (cdUntil > roundNowMs) {
                                            if (cdUntil < soonestCooldown) {
                                                soonestCooldown = cdUntil
                                                deferredTask = task
                                            }
                                            continue
                                        }
                                        val prevStreak = kickThrottleStreakByAcc[task.acc.id] ?: 0
                                        if (prevStreak > 0 && cdUntil > 0L && cdUntil <= roundNowMs) {
                                            kickThrottleStreakByAcc[task.acc.id] = prevStreak - 1
                                            kickCooldownUntilByAcc.remove(task.acc.id)
                                        }
                                    }
                                    val remainNs = task.fireAtNs - System.nanoTime()
                                    if (remainNs >= 1_000_000L) {
                                        sleepPreciseMs(remainNs / 1_000_000.0)
                                        if (isCancelled() || isTargetKicked(task.target)) continue
                                    }
                                    if (dispatchBurstKick(task.acc, task.target)) {
                                        sentAnyInRound = true
                                        sentAnyGlobalWave = true
                                    } else {
                                        sendFailInRound++
                                    }
                                    if (areAllTargetsDone()) {
                                        allCompletedByKick = true
                                        break
                                    }
                                }
                                if (!sentAnyInRound && deferredTask != null && !isCancelled() && !isTargetKicked(deferredTask.target)) {
                                    if (dispatchBurstKick(deferredTask.acc, deferredTask.target)) {
                                        sentAnyInRound = true
                                        sentAnyGlobalWave = true
                                    } else {
                                        sendFailInRound++
                                    }
                                }

                                scheduleEmit(if (loop == 1 && roundIdx == 0) 20L else 65L)

                                updateAdaptivePenalty(orderedSocks.size, sendFailInRound)
                                if (sendFailInRound > 0 && !isCancelled()) {
                                    sleepPreciseMs(2.0)
                                }

                                if (!sentAnyInRound && !sentAnyGlobalWave && getSortedReadyAccounts().isEmpty()) {
                                    abortedNoSockets = true
                                    break
                                }
                                if (allCompletedByKick || abortedNoSockets) break

                                val hasNextTargetOrLoop = roundIdx < enemyCount - 1 || isAuto || loop < maxLoops
                                if (sentAnyInRound && hasNextTargetOrLoop && !isCancelled()) {
                                    val effectiveGapMs = if (autoDelayActive) {
                                        computeAutoDelayMs(if (loopInRoom.isNotEmpty()) loopInRoom else loopFallback)
                                            .also { lastAutoDelayMs = it }
                                    } else {
                                        targetDelay
                                    }
                                    if (effectiveGapMs > 0.0) {
                                        sleepPreciseMs(effectiveGapMs)
                                    }
                                }
                            }
                        }

                if (allCompletedByKick || abortedNoSockets) break
                if (!isCancelled() && (isAuto || loop < maxLoops)) {
                    Thread.yield()
                }
                loop++
            }

            if (voteKickRunId.get() == myRunId) {
                val autoDelayTag = if (vkAutoDelay) " [Auto ${lastAutoDelayMs}ms]" else ""
                val adaptiveTag = if (adaptiveWavePenaltyMs > 0) " [Adaptive +${adaptiveWavePenaltyMs}ms]" else ""
                vkLastResult = when {
                    cancelVoteKick.get() -> "Dihentikan ($vkSent kick terkirim, loop $vkCurrentLoop/${if (vkAutoKickLoop) "∞" else max(1, vkLoopCount)})$autoDelayTag$adaptiveTag."
                    abortedNoSockets -> "Dihentikan: semua socket terputus ($vkSent kick terkirim)."
                    allCompletedByKick -> "Selesai lebih cepat: semua target selesai / sudah ditandai KICKED ($vkSent kick terkirim)$autoDelayTag$adaptiveTag."
                    else -> "Selesai ${max(1, vkLoopCount)} putaran ($vkSent kick terkirim)$autoDelayTag$adaptiveTag."
                }
            }
        } finally {
            if (voteKickRunId.get() == myRunId) {
                vkRunning = false
                if (cancelVoteKick.get() && vkLastResult.isNullOrBlank()) {
                    vkLastResult = "Dihentikan oleh pengguna."
                }
                emitNow()
            }
        }
        return localSent
    }

    fun runVoteKick(overridePatch: JSONObject?, skipStartDelay: Boolean = false): JSONObject {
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
        val rawInitial = eligibleInitial.filter { !isTargetKicked(it) }
        if (rawInitial.isEmpty()) {
            throw IllegalStateException("Semua target yang dipilih sudah ditandai KICKED.")
        }

        val myRunId = voteKickRunId.incrementAndGet()
        cancelVoteKick.set(false)
        vkRunning = true
        vkSent = 0
        vkSucceeded = 0
        vkFailed = 0
        vkCurrentLoop = if (!skipStartDelay && vkTimerKickAllMs > 0L) 0 else 1
        vkTotalLoops = if (vkAutoKickLoop) 0 else vkLoopCount
        vkStartedAt = nowIso()
        vkLastResult = "Menjalankan ${if (vkKickMethod == "wingchun") "WINGCHUN" else "ROTARY"} OP_KICK..."
        emitNow()

        workerExecutor.execute {
            try {
                executeVoteKickInternal(roomId, myRunId, skipWhenEmpty = false, skipStartDelay = skipStartDelay)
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

    fun stopVoteKick() {
        cancelVoteKick.set(true)
        voteKickRunId.incrementAndGet()
        clearWingchunTrigger()
        vkRunning = false
        vkLastResult = "Dihentikan oleh pengguna."
        emitNow()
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
                    for (acc in initialReady) {
                        if (isFloodCancelled(myRunId)) return@execute
                        joinRoomInternal(acc, roomId, 0L, true, myRunId)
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
                            if (dFlood > 0L) {
                                sleepInterruptibleFlood(dFlood, myRunId)
                            } else {
                                Thread.yield()
                            }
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
                            if (dFast > 0L) {
                                sleepInterruptibleFlood(dFast, myRunId)
                            } else {
                                Thread.yield()
                            }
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
                                try { leaveRoom(roomId, acc.id, true) } catch (_: Throwable) {}
                            }
                            if (isFloodCancelled(myRunId)) break
                            floodStatusText = "ROLLFLOOD aktif • Loop #$loopCount • Soket $socketOrderNum (${acc.username}) send acak & leave • $floodSentCount terkirim"
                            scheduleEmit(100L)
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
        put("packetLossPct", acc.packetLossPct ?: JSONObject.NULL)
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
        put("delayWingchunMs", vkDelayWingchunMs)
        put("targets", listToJsonArray(vkTargets))
        put("whitelist", listToJsonArray(vkWhitelist))
        put("suicideEnabled", vkSuicideEnabled)
        put("suicideCount", vkSuicideCount)
        put("autoKickLoop", vkAutoKickLoop)
        put("autoDelay", vkAutoDelay)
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
                put("voteTimer", buildVoteTimerJson())
                put("kickSync", buildKickSyncJson(vkRoomId))
                put("kickedTargets", buildKickedTargetsArray())
                put("bank", buildBankJson())
                put("flatRun", buildFlatRunJson())
                put("floodRun", buildFloodJson())
                put("guard", buildGuardJson())
                put("logs", logsArr)
            }
        }
    }

    private fun buildKickSyncJson(roomId: String): JSONObject {
        val cleanRoom = roomId.trim()
        val ready = accounts.values.filter { it.phase == "ready" }
        val inRoom = if (cleanRoom.isNotEmpty()) ready.filter { findMatchingJoinedRoom(it, cleanRoom) != null } else ready
        val pool = if (inRoom.isNotEmpty()) inRoom else ready
        val rttList = pool.mapNotNull { it.rttAvgMs ?: it.latencyMs }.filter { it > 0 }
        val minList = pool.mapNotNull { it.rttMinMs ?: it.latencyMs }.filter { it > 0 }
        val jitterList = pool.mapNotNull { it.jitterMs }.filter { it >= 0 }
        val lossList = pool.mapNotNull { it.packetLossPct }
        val totalSendErrors = pool.sumOf { it.udpSendErrors.get() }
        val rttMs = if (rttList.isNotEmpty()) kotlin.math.round(rttList.average()).toInt() else null
        val minRttMs = minList.minOrNull()
        val jitterMs = if (jitterList.isNotEmpty()) kotlin.math.round(jitterList.average()).toInt() else null
        val oneWayMs = if (rttMs != null) (rttMs / 2).coerceIn(0, 140) else 0
        val jitterLeadMs = if (jitterMs != null && jitterMs > 0) (jitterMs / 2).coerceIn(0, 40) else 0
        val leadMs = (oneWayMs + jitterLeadMs).coerceAtMost(180)
        val lossPct = if (lossList.isNotEmpty()) kotlin.math.round(lossList.average()).toInt() else null
        return JSONObject().apply {
            put("rttMs", rttMs ?: JSONObject.NULL)
            put("minRttMs", minRttMs ?: JSONObject.NULL)
            put("jitterMs", jitterMs ?: JSONObject.NULL)
            put("oneWayMs", oneWayMs)
            put("jitterLeadMs", jitterLeadMs)
            put("leadMs", leadMs)
            put("skewMs", 0)
            put("skewSamples", 0)
            put("source", "none")
            put("updatedAtMs", JSONObject.NULL)
            put("lossPct", lossPct ?: JSONObject.NULL)
            put("udpSendErrors", totalSendErrors)
        }
    }

    fun destroy() {
        if (!destroyed.compareAndSet(false, true)) return
        cancelVoteKick.set(true)
        abortPendingFloodRuns()
        cancelGuardBan.set(true)
        vtKickAllTimer?.cancel(false)
        clearWingchunTrigger()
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
