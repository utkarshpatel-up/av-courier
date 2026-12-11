package com.house.avcourier.companion

import android.os.Build
import android.os.Handler
import android.os.Looper
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import okhttp3.sse.EventSource
import okhttp3.sse.EventSourceListener
import okhttp3.sse.EventSources
import org.json.JSONArray
import org.json.JSONException
import org.json.JSONObject
import java.io.File
import java.io.IOException
import java.net.ConnectException
import java.net.UnknownHostException
import java.util.concurrent.CopyOnWriteArraySet
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.zip.GZIPInputStream

/** code 0 = the PC could not be reached. */
class PcError(message: String, val code: Int = 0) : Exception(message)

/** A string field that may be missing or JSON null. */
fun JSONObject.str(key: String): String = if (isNull(key)) "" else optString(key)

fun JSONArray?.objects(): List<JSONObject> =
    if (this == null) emptyList() else (0 until length()).mapNotNull { optJSONObject(it) }

/**
 * The link to AV Courier on the PC (electron/remote.js): pairing, calls on its
 * `api`, and the event stream that carries queue progress, new requests and
 * messages the PC wants this phone to send.
 *
 * Protocol v2 (Protocol.kt): every request carries the protocol version, the PC's
 * version is checked whenever it announces one, ordinary calls fail over between
 * the PC's stored addresses, phone sends are deduplicated on disk and reported
 * with a distinct outcome, and requests caught here are kept until the PC
 * explicitly acknowledges them.
 */
class PcLink(private val app: App) {
    companion object {
        // Same as electron/notifier.js TEMPLATES; the PC's own versions replace these once connected.
        val DEFAULT_TEMPLATES = mapOf(
            "copyDone" to "Hi {name}, the data you asked for is ready.\n{job}: {files} files, {size}, copied to {dest} and verified.",
            "located" to "Hi {name}, here is where it is:\n{rows}",
            "notFound" to "Hi {name}, I could not find \"{query}\" in the archive. Can you send the date, place or drive/tape number?",
            "ready" to "Hi {name}, the data you asked for is ready.",
        )
        private val UNREACHABLE = "Could not reach the PC. Is the phone on the same Wi-Fi, and is the phone remote on in AV Courier → Settings?"
    }

    private val prefs get() = app.prefs
    private val jsonType = "application/json; charset=utf-8".toMediaType()
    private val http = OkHttpClient.Builder().connectTimeout(4, TimeUnit.SECONDS).readTimeout(30, TimeUnit.SECONDS).build()
    // Replies may wait for WhatsApp Web on the PC, then for this phone: give them time.
    private val slow = http.newBuilder().readTimeout(200, TimeUnit.SECONDS).build()
    // The PC pings the stream every 25 s; silence for longer means the link is gone.
    private val stream = http.newBuilder().readTimeout(70, TimeUnit.SECONDS).build()
    private val main = Handler(Looper.getMainLooper())
    private val io = Executors.newSingleThreadExecutor()
    private val listeners = CopyOnWriteArraySet<(String) -> Unit>()
    private val stateFile = File(app.filesDir, "pc-state.json")
    private val startedAt = System.currentTimeMillis()

    /** Sends the PC asked for, remembered across process death (dedupe + outcome reports). */
    val ledger = SendLedger(app.filesDir)

    /** True while the event stream to the PC is open. */
    @Volatile
    var connected = false
        private set

    /** The PC's protocol version as last announced (null: a v1 PC that announces none). */
    @Volatile
    var pcProtocol: Int? = null
        private set

    @Volatile
    var protocolVerdict: Protocol.Verdict = Protocol.Verdict.LEGACY
        private set

    /** Why the PC cannot be used until something is updated, or null. */
    val protocolProblem: String? get() = Protocol.problem(protocolVerdict, pcProtocol)

    /** Set when the saved PC state was damaged and quarantined (kept, not silently reset). */
    @Volatile
    var stateError: String = ""
        private set

    /** The PC's last known state (kept on disk, so it is there when the PC is off). */
    @Volatile
    var state: JSONObject = loadState()
        private set

    private var source: EventSource? = null
    private var backoff = 2000L
    private var hostIndex = 0
    private var wanted = false

    fun listen(l: (String) -> Unit) { listeners.add(l) }
    fun unlisten(l: (String) -> Unit) { listeners.remove(l) }
    private fun emit(what: String) { main.post { for (l in listeners) l(what) } }

    private fun base(host: String) = "http://${Hosts.urlHost(host)}:${prefs.port}"
    private fun base(): String {
        val h = prefs.hosts
        return base(h[hostIndex % h.size])
    }

    private fun Request.Builder.protocol(): Request.Builder =
        header(Protocol.HEADER, Protocol.CURRENT.toString())
            .header(Protocol.HEADER_MIN, Protocol.MIN.toString())

    /** Records the PC's announced version; returns the upgrade problem, if any. */
    private fun noteProtocol(announced: Int?): String? {
        if (announced == null) return protocolProblem
        if (announced != pcProtocol) {
            pcProtocol = announced
            protocolVerdict = Protocol.negotiate(announced)
            emit("protocol")
        }
        return protocolProblem
    }

    private fun noteProtocolHeader(res: Response): String? =
        noteProtocol(res.header(Protocol.HEADER)?.toIntOrNull())

    // ---------------------------------------------------------------- calls (blocking: never on the main thread)
    private fun errorText(body: String, code: Int): String {
        val e = try { JSONObject(body).str("error") } catch (x: JSONException) { "" }
        return e.ifBlank { "The PC answered $code" }
    }

    /**
     * One HTTP call to the PC, failing over between its stored addresses: a connect
     * failure (the request never left the phone) and any failure of a GET move on to
     * the next address; a POST that may have reached the PC is not repeated on
     * another address, because the same PC would do it twice. The address that
     * worked becomes the first tried next time.
     */
    private fun exec(client: OkHttpClient, path: String, body: JSONObject?): String {
        val token = prefs.token ?: throw PcError("Not paired with a PC")
        val hosts = prefs.hosts
        if (hosts.isEmpty()) throw PcError("Not paired with a PC")
        // No pre-check on a known protocol problem: the call itself re-negotiates, so
        // updating the PC (or this app) heals the link without re-pairing.
        var lastProblem: PcError = PcError(UNREACHABLE)
        for (step in hosts.indices) {
            val index = (hostIndex + step) % hosts.size
            val host = hosts[index]
            val rb = Request.Builder().url(base(host) + path)
                .header("Authorization", "Bearer $token").protocol()
            if (body != null) rb.post(body.toString().toRequestBody(jsonType)) else rb.get()
            try {
                client.newCall(rb.build()).execute().use { res ->
                    val text = res.body?.string() ?: ""
                    noteProtocolHeader(res)?.let { throw PcError(it, 426) }
                    if (res.code == 401) {
                        onUnpaired()
                        throw PcError("The PC no longer knows this phone: pair it again", 401)
                    }
                    if (!res.isSuccessful) throw PcError(errorText(text, res.code), res.code)
                    if (index != hostIndex) {
                        hostIndex = index
                        prefs.hosts = listOf(host) + hosts // last good address first
                        hostIndex = 0
                    }
                    return text
                }
            } catch (e: PcError) {
                throw e // the PC answered: its answer stands, no failover
            } catch (e: IOException) {
                val neverSent = e is ConnectException || e is UnknownHostException
                if (!neverSent && body != null) {
                    throw PcError("Lost the PC mid-call: it may or may not have done it. Check before trying again.")
                }
                lastProblem = PcError(UNREACHABLE)
                // try the PC's next address
            }
        }
        throw lastProblem
    }

    /** Calls a method of the PC's `api` (only those remote.js allows). */
    fun call(method: String, vararg args: Any?): Any? {
        val arr = JSONArray()
        for (a in args) arr.put(a ?: JSONObject.NULL)
        // Replies may wait for WhatsApp Web; drive and tape scans can take minutes.
        val client = if (method in setOf("replyToRequest", "notifyJob", "rescanDrives", "scanTape")) slow else http
        val body = JSONObject().put("method", method).put("args", arr)
            .put("protocol", Protocol.CURRENT).put("protocolMin", Protocol.MIN)
        val o = JSONObject(exec(client, "/api/call", body))
        if (!o.isNull("protocol")) noteProtocol(o.optInt("protocol"))?.let { throw PcError(it, 426) }
        return if (o.isNull("result")) null else o.get("result")
    }

    fun refresh(): JSONObject {
        val s = JSONObject(exec(http, "/api/state", null))
        if (!s.isNull("protocol")) noteProtocol(s.optInt("protocol"))?.let { throw PcError(it, 426) }
        setState(s)
        return s
    }

    // ---------------------------------------------------------------- pairing
    /**
     * Pairs with an offer the user has confirmed on screen. Hosts are validated again
     * here (private/local/Tailscale only), whatever the caller believed.
     * Returns null when paired, otherwise what went wrong. Blocking.
     */
    fun pair(hosts: List<String>, port: Int, code: String): String? {
        val offer = when (val parsed = Hosts.offer(hosts, port, code)) {
            is Hosts.Parsed.Bad -> return parsed.reason
            is Hosts.Parsed.Ok -> parsed.offer
        }
        var problem = UNREACHABLE
        for (h in offer.hosts) {
            try {
                val body = JSONObject().put("code", offer.code).put("name", "${Build.MANUFACTURER} ${Build.MODEL}")
                    .put("protocol", Protocol.CURRENT).put("protocolMin", Protocol.MIN)
                val req = Request.Builder().url("http://${Hosts.urlHost(h)}:${offer.port}/pair")
                    .protocol().post(body.toString().toRequestBody(jsonType)).build()
                http.newCall(req).execute().use { res ->
                    val text = res.body?.string() ?: ""
                    // A PC speaking an incompatible protocol is not paired with at all:
                    // no token is stored for a link neither side understands.
                    val announced = res.header(Protocol.HEADER)?.toIntOrNull()
                        ?: try { JSONObject(text).takeIf { !it.isNull("protocol") }?.optInt("protocol") } catch (e: JSONException) { null }
                    Protocol.problem(Protocol.negotiate(announced), announced)?.let { return it }
                    if (!res.isSuccessful) return errorText(text, res.code)
                    val token = JSONObject(text).optString("token")
                    if (token.isEmpty()) return "Something answered at $h:${offer.port}, but it is not AV Courier."
                    prefs.token = token
                    if (prefs.token == null) return "This phone cannot store the PC key safely (no Android Keystore)."
                    prefs.hosts = listOf(h) + offer.hosts
                    prefs.port = offer.port
                    pcProtocol = announced
                    protocolVerdict = Protocol.negotiate(announced)
                    hostIndex = 0
                    wanted = true
                    restart()
                    return null
                }
            } catch (e: ConnectException) {
                problem = UNREACHABLE
            } catch (e: UnknownHostException) {
                problem = UNREACHABLE
            } catch (e: IOException) {
                // The code is one-time: if the request reached the PC, trying the next
                // address with the same code would only be refused. Say so plainly.
                return "The PC may have accepted the code but its answer was lost. Show a new code on the PC and pair again."
            } catch (e: JSONException) {
                problem = "Something answered at $h:${offer.port}, but it is not AV Courier."
            }
        }
        return problem
    }

    fun unpair() {
        prefs.token = null
        prefs.hosts = emptyList()
        pcProtocol = null
        protocolVerdict = Protocol.Verdict.LEGACY
        stop()
    }

    private fun onUnpaired() {
        prefs.token = null
        main.post { source?.cancel(); source = null; connected = false }
        emit("unpaired")
    }

    // ---------------------------------------------------------------- event stream
    fun start() {
        wanted = true
        main.post { if (source == null && prefs.paired) connect() }
    }

    fun stop() {
        wanted = false
        main.post { source?.cancel(); source = null; connected = false; emit("link") }
    }

    private fun restart() {
        main.post { source?.cancel(); source = null; connected = false; connect() }
    }

    private fun connect() {
        val token = prefs.token ?: return
        if (prefs.hosts.isEmpty()) return
        // caps=claim: the PC offers sends by id (send-available) and this
        // phone claims one (POST /api/claim) before seeing its text, so
        // exactly one phone ever holds a message.
        val req = Request.Builder().url(base() + "/api/events?caps=claim")
            .header("Authorization", "Bearer $token").header("Accept", "text/event-stream").protocol().build()
        source = EventSources.createFactory(stream).newEventSource(req, object : EventSourceListener() {
            override fun onOpen(eventSource: EventSource, response: Response) {
                val problem = noteProtocolHeader(response)
                main.post {
                    if (source !== eventSource) return@post
                    if (problem != null) {
                        source?.cancel(); source = null; connected = false
                        emit("protocol")
                        return@post
                    }
                    connected = true
                    backoff = 2000L
                    emit("link")
                }
                if (problem == null) io.execute {
                    try { refresh() } catch (e: Exception) { /* the stream will bring news */ }
                    flushReports()
                    forwardPendingNow()
                    syncCatalog()
                }
            }

            override fun onEvent(eventSource: EventSource, id: String?, type: String?, data: String) {
                handle(type ?: "message", data)
            }

            override fun onClosed(eventSource: EventSource) = lost(eventSource, null)

            override fun onFailure(eventSource: EventSource, t: Throwable?, response: Response?) = lost(eventSource, response?.code)
        })
    }

    private fun lost(es: EventSource, code: Int?) {
        main.post {
            if (source !== es) return@post
            source = null
            connected = false
            emit("link")
            if (code == 401) { onUnpaired(); return@post }
            if (!wanted || !prefs.paired || protocolProblem != null) return@post
            hostIndex++ // try the PC's other address next
            main.postDelayed({ if (source == null && wanted) connect() }, backoff)
            backoff = minOf(backoff * 2, 60_000L)
        }
    }

    private fun handle(type: String, data: String) {
        try {
            when (type) {
                "send" -> io.execute { deliver(JSONObject(data)) }
                // A message is available: claim it before seeing its text.
                "send-available" -> io.execute {
                    val m = JSONObject(data)
                    claimAndDeliver(m.str("id"), m.optInt("attempt", 1).coerceAtLeast(1))
                }
                // Another phone sent this attempt: never send it here as well.
                "sent" -> JSONObject(data).let { m ->
                    m.str("id").takeIf { it.isNotEmpty() }
                        ?.let { ledger.noteSentElsewhere(it, m.optInt("attempt", 1).coerceAtLeast(1)) }
                }
                // A copy finished on the PC, and whether the requester was told.
                "notice" -> JSONObject(data).let { Notifications.notice(app, it.str("title"), it.str("body"), it.optBoolean("ok", true)) }
                "queue", "status" -> {
                    synchronized(this) { state.put(type, JSONObject(data)) }
                    emit(type)
                }
                "requests" -> {
                    synchronized(this) { state.put(type, JSONArray(data)) }
                    saveState()
                    emit(type)
                }
                // The PC's lists of verified businesses and ignored senders changed.
                "ignored" -> {
                    synchronized(this) { state.put("ignored", JSONObject(data)) }
                    saveState()
                    emit(type)
                }
                // A new catalogue was imported on the PC: fetch it for offline search.
                "catalog" -> {
                    synchronized(this) { state.put("catalogVersion", JSONObject(data).optLong("version")) }
                    io.execute { syncCatalog() }
                }
            }
        } catch (e: JSONException) {
            // ignore a damaged event
        }
    }

    // ---------------------------------------------------------------- sends the PC asks for
    /**
     * The PC could not send on WhatsApp Web: send it from this phone and report back
     * what actually happened — sent, opened-unconfirmed, tap-to-send-pending or
     * failed. The send id is claimed on disk first, so a replay (reconnect, process
     * death, another phone) never sends the same message twice: the stored outcome
     * is reported again instead.
     */
    /**
     * Claims an offered send (POST /api/claim {id}) and delivers the payload
     * only when this phone won the lease. Another phone winning (409), or the
     * message already being handled, is recorded for that attempt so it is
     * never sent here as well. Blocking: call on the io thread.
     */
    private fun claimAndDeliver(id: String, attempt: Int) {
        if (id.isEmpty()) return
        // Already handled here (replay of the offer): report, do not re-claim.
        ledger.get(id, attempt)?.let { existing ->
            if (existing.state == null) {
                ledger.finish(id, SendState.OPENED_UNCONFIRMED, existing.route,
                    "This phone was interrupted while sending: check the chat before sending again", attempt)
            }
            ledger.get(id, attempt)?.let { report(it) }
            return
        }
        val claimed = try {
            JSONObject(exec(http, "/api/claim", JSONObject()
                .put("id", id).put("attempt", attempt).put("protocol", Protocol.CURRENT)))
        } catch (e: PcError) {
            when (e.code) {
                409 -> ledger.noteSentElsewhere(id, attempt) // another phone holds it
                404 -> Unit // unknown to the PC now: nothing to do
                else -> Unit // unreachable/refused: the PC re-offers on reconnect
            }
            return
        }
        if (!claimed.isNull("protocol")) {
            Protocol.problem(Protocol.negotiate(claimed.optInt("protocol")), claimed.optInt("protocol"))
                ?.let { return } // incompatible PC: do not send blind
        }
        if (claimed.optBoolean("alreadyHandled")) {
            if (claimed.str("status") == "sent") ledger.noteSentElsewhere(id, attempt)
            return
        }
        if (claimed.has("to") || claimed.has("text")) deliver(claimed)
    }

    private fun deliver(m: JSONObject) {
        val id = m.str("id")
        if (id.isEmpty()) return
        // Dedupe is per attempt: a forced retry (new attempt) must send, a
        // replay of the same attempt must not.
        val attempt = m.optInt("attempt", 1).coerceAtLeast(1)
        if (!m.isNull("protocol")) {
            Protocol.problem(Protocol.negotiate(m.optInt("protocol")), m.optInt("protocol"))?.let { problem ->
                if (ledger.claim(id, attempt) == null) ledger.finish(id, SendState.FAILED, "phone", problem, attempt)
                ledger.get(id, attempt)?.let { report(it) }
                return
            }
        }
        val existing = ledger.claim(id, attempt)
        if (existing != null) {
            // Already handled (or claimed by a process that died mid-send): report the
            // known outcome, or opened-unconfirmed when nobody knows — never resend.
            if (existing.state == null) {
                ledger.finish(id, SendState.OPENED_UNCONFIRMED, existing.route,
                    "This phone was interrupted while sending: check the chat before sending again", attempt)
            }
            ledger.get(id, attempt)?.let { report(it) }
            return
        }
        val to = m.optJSONObject("to") ?: JSONObject()
        val channel = to.str("channel").ifBlank { "whatsapp" }
        val chat = to.str("chat").ifBlank { to.str("name") }
        val out = try {
            // WhatsApp: their words on top, so the reply is clearly about their message.
            val text = if (channel == "whatsapp") Sender.withQuote(m.str("text"), to.str("quote")) else m.str("text")
            Sender.send(
                app, channel, chat, text, m.str("subject"),
                to.str("address").ifBlank { null },
                pkg = to.str("pkg").ifBlank { null },
                sendId = id,
            )
        } catch (e: Exception) {
            Sender.Outcome(SendState.FAILED, "phone", e.message)
        }
        ledger.finish(id, out.state, out.route, out.error, attempt)
        ledger.get(id, attempt)?.let { report(it) }
    }

    /** The user tapped "I sent it" on a tap-to-send notification. */
    fun markSent(id: String) {
        if (ledger.markSent(id)) io.execute { ledger.latest(id)?.let { report(it) } }
    }

    /**
     * Reports one outcome to the PC. The entry stays unreported until the PC answers,
     * so an outcome it never heard is reported again on the next connection (and
     * every 15 minutes via the reminder worker). Blocking.
     */
    private fun report(e: SendLedger.Entry) {
        val state = e.state ?: return
        if (!prefs.paired) return
        try {
            exec(http, "/api/sent", JSONObject()
                .put("id", e.id)
                .put("attempt", e.attempt)
                .put("ok", state.ok) // v1 PCs: true only when it really was sent
                .put("state", state.wire)
                .put("status", state.wire)
                .put("route", e.route)
                .put("error", e.error ?: JSONObject.NULL)
                .put("protocol", Protocol.CURRENT))
            // Any answer means the PC heard it (even "unknown message": it has
            // already timed out or another phone reported first).
            ledger.markReported(e.id, e.attempt)
        } catch (x: PcError) {
            if (x.code != 401) main.postDelayed({ io.execute { flushReports() } }, 30_000L)
        }
    }

    /** Reports every outcome the PC has not acknowledged. Blocking. */
    fun flushReports() {
        if (!prefs.paired) return
        for (e in ledger.unreported()) {
            if (e.state == null) {
                // Claimed before this process started and never finished: the send
                // was interrupted. Unknown is reported as opened-unconfirmed.
                if (e.at >= startedAt) continue // a send in flight right now
                ledger.finish(e.id, SendState.OPENED_UNCONFIRMED, e.route,
                    "This phone was interrupted while sending: check the chat before sending again", e.attempt)
            }
            ledger.get(e.id, e.attempt)?.let { report(it) }
        }
    }

    // ---------------------------------------------------------------- requests caught on the phone
    fun forwardPending() { io.execute { flushReports(); forwardPendingNow() } }

    /**
     * Hands caught requests to the PC. A message is removed here only when the PC
     * explicitly acknowledges it (an id, accepted, or a definitive ignored/duplicate
     * answer). Errors and unreadable answers keep it, with backoff, until it is
     * acknowledged or dead-lettered (kept and shown — see ForwardPolicy).
     */
    private fun forwardPendingNow() {
        if (!prefs.paired) return
        val now = System.currentTimeMillis()
        for (r in app.inbox.all().filter { it.pending.isNotEmpty() }) {
            for (p in r.pending.toList()) {
                if (p.dead || p.nextTryAt > now) continue
                val msg = JSONObject().put("channel", r.channel).put("externalId", p.externalId)
                    .put("from", JSONObject().put("name", r.chat).put("chat", r.chat).put("pkg", r.pkg))
                    .put("subject", r.subject).put("text", p.text).put("receivedAt", p.at)
                    .put("scanned", p.externalId.startsWith(Inbox.SCAN))
                var pcId = ""
                var definitive = false
                val outcome = try {
                    when (val res = call("phoneRequest", msg)) {
                        is JSONObject -> {
                            pcId = res.str("id")
                            definitive = res.optBoolean("ignored") || res.optBoolean("duplicate")
                            when {
                                pcId.isNotEmpty() || res.optBoolean("accepted") -> ForwardPolicy.Outcome.ACKED
                                definitive -> ForwardPolicy.Outcome.DEFINITIVE
                                else -> ForwardPolicy.Outcome.REFUSED // an answer that acknowledges nothing
                            }
                        }
                        else -> ForwardPolicy.Outcome.REFUSED // malformed answer: keep it
                    }
                } catch (e: PcError) {
                    when {
                        e.code == 0 -> ForwardPolicy.Outcome.UNREACHABLE
                        e.code == 401 -> return // unpaired: keep everything
                        else -> ForwardPolicy.Outcome.REFUSED
                    }
                }
                val decision = ForwardPolicy.decide(outcome, p.attempts)
                app.inbox.update(r.id) { x ->
                    val mine = x.pending.find { it.externalId == p.externalId } ?: return@update
                    if (decision.drop) {
                        x.pending.remove(mine)
                        if (pcId.isNotEmpty()) {
                            if (x.pcId == null) x.history.add("Handed to the PC")
                            x.pcId = pcId
                        } else if (definitive) {
                            x.history.add("The PC did not need this message (ignored or already known)")
                        }
                    } else {
                        if (decision.countAttempt) mine.attempts++
                        mine.nextTryAt = System.currentTimeMillis() + decision.retryInMs
                        mine.lastError = when (outcome) {
                            ForwardPolicy.Outcome.UNREACHABLE -> "PC not reachable"
                            else -> "The PC did not acknowledge it"
                        }
                        if (decision.deadLetter && !mine.dead) {
                            mine.dead = true
                            x.history.add("Could not hand this to the PC after ${mine.attempts} tries: kept on this phone")
                        }
                    }
                }
                if (outcome == ForwardPolicy.Outcome.UNREACHABLE) return // PC is off: try again later
            }
        }
    }

    // ---------------------------------------------------------------- catalogue for offline search
    private val catalogFile = File(app.filesDir, "catalog.ndjson.gz")
    private val catalogClient = http.newBuilder().readTimeout(120, TimeUnit.SECONDS).build()

    /** The PC's catalogue as last downloaded; searched on the phone (Catalog.kt). */
    @Volatile
    var catalog: Catalog? = null
        private set

    @Volatile
    var catalogError = ""
        private set

    /** At start: the copy kept from last time. */
    fun loadCatalog() {
        io.execute {
            try {
                if (catalogFile.exists()) { catalog = readCatalog(catalogFile); emit("catalog") }
            } catch (e: Exception) {
                // Keep the damaged copy aside instead of deleting it; fetch a fresh one.
                val kept = AtomicStore.quarantine(catalogFile)
                catalogError = "The saved catalogue could not be read" +
                    (if (kept != null) " (kept as ${kept.name})" else "") + ": it is fetched again from the PC"
                prefs.catalogVersion = 0
            }
        }
    }

    private fun readCatalog(f: File) = GZIPInputStream(f.inputStream().buffered()).bufferedReader().use { Catalog.read(it) }

    /** Fetches the catalogue when the PC has a newer one than this phone (any of its addresses). */
    private fun syncCatalog() {
        val v = state.optLong("catalogVersion")
        if (v <= 0 || (v == prefs.catalogVersion && catalog != null)) return
        val token = prefs.token ?: return
        emit("catalog-loading")
        var problem: String? = null
        for (host in prefs.hosts) {
            try {
                // Asking for gzip ourselves keeps OkHttp from unpacking it: it is stored packed.
                val req = Request.Builder().url(base(host) + "/api/catalog")
                    .header("Authorization", "Bearer $token").header("Accept-Encoding", "gzip").protocol().build()
                catalogClient.newCall(req).execute().use { res ->
                    noteProtocolHeader(res)?.let { throw PcError(it, 426) }
                    if (res.code == 401) { onUnpaired(); throw PcError("The PC no longer knows this phone: pair it again", 401) }
                    if (!res.isSuccessful) throw PcError("The PC answered ${res.code}", res.code)
                    val bytes = res.body!!.byteStream().use { Sheet.readCapped(it, 64 * 1024 * 1024) }
                    val tmp = File(catalogFile.path + ".tmp")
                    AtomicStore.write(tmp, bytes)
                    val c = readCatalog(tmp) // check it before replacing the old copy
                    AtomicStore.write(catalogFile, bytes)
                    tmp.delete()
                    catalog = c
                    prefs.catalogVersion = res.header("X-Catalog-Version")?.toLongOrNull() ?: v
                    catalogError = ""
                }
                problem = null
                break
            } catch (e: ConnectException) {
                problem = UNREACHABLE // try the next address
            } catch (e: UnknownHostException) {
                problem = UNREACHABLE
            } catch (e: Exception) {
                problem = e.message
                break
            }
        }
        if (problem != null) catalogError = "Catalogue not updated: $problem"
        emit("catalog")
    }

    // ---------------------------------------------------------------- state
    private fun loadState(): JSONObject {
        val loaded = AtomicStore.read(stateFile) { JSONObject(it) }
        loaded.quarantined?.let {
            stateError = "The saved PC state was damaged and kept as ${it.name}" +
                if (loaded.fromBackup) "; the previous copy was restored." else "; it will be fetched from the PC again."
        }
        return loaded.value ?: JSONObject()
    }

    private fun setState(s: JSONObject) {
        synchronized(this) { state = s }
        s.optJSONObject("templates")?.let { prefs.templatesJson = it.toString() }
        saveState()
        emit("state")
    }

    private fun saveState() {
        try { AtomicStore.writeText(stateFile, synchronized(this) { state.toString() }) }
        catch (e: IOException) { /* next time */ }
    }

    fun requests(): List<JSONObject> = state.optJSONArray("requests").objects()
    fun request(pcId: String): JSONObject? = requests().find { it.str("id") == pcId }
    fun queue(): JSONObject? = state.optJSONObject("queue")
    fun drives(): List<JSONObject> = state.optJSONObject("status")?.optJSONObject("drives")?.optJSONArray("drives").objects()
    fun recentDest(): List<String> {
        val a = state.optJSONArray("recentDest") ?: return emptyList()
        return (0 until a.length()).map { a.optString(it) }.filter { it.isNotBlank() }
    }

    fun template(key: String): String {
        val pc = try { prefs.templatesJson?.let { JSONObject(it).str(key) } } catch (e: JSONException) { null }
        return pc?.takeIf { it.isNotBlank() } ?: DEFAULT_TEMPLATES[key] ?: ""
    }
}

/** electron/notifier.js fill() and firstName(). */
object Templates {
    fun fill(tpl: String, vars: Map<String, String>): String =
        Regex("""\{(\w+)\}""").replace(tpl) { m -> vars[m.groupValues[1]] ?: m.value }

    fun firstName(n: String?): String =
        (n ?: "").replace(Regex("""\s*\(.*\)$"""), "").trim().split(Regex("""\s+""")).firstOrNull()?.takeIf { it.isNotEmpty() } ?: "there"
}
