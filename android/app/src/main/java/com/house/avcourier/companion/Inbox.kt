package com.house.avcourier.companion

import android.content.Context
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.util.UUID
import java.util.concurrent.CopyOnWriteArraySet

/**
 * A message waiting to be handed to the PC. It stays here until the PC explicitly
 * acknowledges it; refusals count attempts with backoff, and after
 * [ForwardPolicy.MAX_ATTEMPTS] it is dead-lettered — kept and shown, never deleted.
 */
class Pending(
    val externalId: String,
    val text: String,
    val at: Long,
    var attempts: Int = 0,
    var nextTryAt: Long = 0,
    var lastError: String? = null,
    var dead: Boolean = false,
) {
    fun toJson() = JSONObject().put("externalId", externalId).put("text", text).put("at", at)
        .put("attempts", attempts).put("nextTryAt", nextTryAt)
        .put("lastError", lastError ?: JSONObject.NULL).put("dead", dead)

    companion object {
        fun from(o: JSONObject) = Pending(
            o.getString("externalId"), o.getString("text"), o.getLong("at"),
            attempts = o.optInt("attempts"), nextTryAt = o.optLong("nextTryAt"),
            lastError = if (o.isNull("lastError")) null else o.optString("lastError").ifEmpty { null },
            dead = o.optBoolean("dead"),
        )
    }
}

/** A data request as the phone knows it. */
class LocalRequest(
    val id: String,
    val channel: String,
    val pkg: String,
    val chat: String,
    var sender: String,
    var subject: String,
    var text: String,
    val receivedAt: Long,
    var lastAt: Long,
    var score: Int,
    var status: String, // new, maybe, replied, closed
    var pcId: String?,
    var remindedAt: Long,
    val pending: MutableList<Pending>,
    val history: MutableList<String>,
) {
    val open get() = status == "new"
    val summary get() = text.split('\n')[0].take(140)
    /** Messages the PC has repeatedly refused: shown to the user, kept until they act. */
    val deadLetter get() = pending.any { it.dead }

    fun toJson(): JSONObject = JSONObject()
        .put("id", id).put("channel", channel).put("pkg", pkg).put("chat", chat).put("sender", sender)
        .put("subject", subject).put("text", text).put("receivedAt", receivedAt).put("lastAt", lastAt)
        .put("score", score).put("status", status).put("pcId", pcId ?: JSONObject.NULL).put("remindedAt", remindedAt)
        .put("pending", JSONArray(pending.map { it.toJson() }))
        .put("history", JSONArray(history))

    companion object {
        fun from(o: JSONObject): LocalRequest {
            val pending = o.optJSONArray("pending") ?: JSONArray()
            val history = o.optJSONArray("history") ?: JSONArray()
            return LocalRequest(
                id = o.getString("id"), channel = o.getString("channel"), pkg = o.optString("pkg"),
                chat = o.getString("chat"), sender = o.optString("sender"), subject = o.optString("subject"),
                text = o.optString("text"), receivedAt = o.getLong("receivedAt"), lastAt = o.optLong("lastAt"),
                score = o.optInt("score"), status = o.optString("status", "new"),
                pcId = if (o.isNull("pcId")) null else o.optString("pcId"), remindedAt = o.optLong("remindedAt"),
                pending = MutableList(pending.length()) { Pending.from(pending.getJSONObject(it)) },
                history = MutableList(history.length()) { history.getString(it) },
            )
        }
    }
}

/**
 * The phone's own inbox. Same rules as the PC (electron/main.js incoming()):
 * a WhatsApp message joins an open request from the same chat if it comes
 * within 10 minutes; otherwise it starts a new one when Heuristic says it is a
 * request, or a "maybe" when it scores 15 or more. Small talk is dropped.
 */
class Inbox(ctx: Context) {
    companion object {
        const val GROUP_WINDOW_MS = 10 * 60_000L
        const val MAYBE_SCORE = 15
        /** externalId prefix of requests read from a picture (the PC keeps them whatever their score). */
        const val SCAN = "scan:"
        const val MAX_ITEMS = 500
    }

    class Added(val request: LocalRequest, val announce: Boolean)

    private val file = File(ctx.filesDir, "inbox.json")
    private val items = mutableListOf<LocalRequest>()
    private val seen = LinkedHashSet<String>()
    private val listeners = CopyOnWriteArraySet<() -> Unit>()

    init { load() }

    @Synchronized
    fun all(): List<LocalRequest> = items.toList()

    @Synchronized
    fun get(id: String): LocalRequest? = items.find { it.id == id }

    @Synchronized
    fun byPcId(pcId: String): LocalRequest? = items.find { it.pcId == pcId }

    fun listen(l: () -> Unit) = listeners.add(l)
    fun unlisten(l: () -> Unit) = listeners.remove(l)

    @Synchronized
    fun add(m: Caught): Added? {
        if (!seen.add(m.externalId)) return null // WhatsApp repeats unread messages in every notification
        while (seen.size > 2000) seen.remove(seen.first())
        val line = if (m.isGroup && m.sender != m.chat) "${m.sender}: ${m.text}" else m.text

        if (m.channel == "whatsapp") {
            val open = items.find { it.channel == "whatsapp" && it.chat == m.chat && it.status in setOf("new", "maybe") && m.at - it.lastAt < GROUP_WINDOW_MS }
            if (open != null) {
                open.text += "\n" + line
                open.lastAt = m.at
                val h = Heuristic.heuristic(open.text)
                open.score = h.score
                open.pending.add(Pending(m.externalId, m.text, m.at))
                var announce = false
                if (open.status == "maybe" && h.isRequest) { open.status = "new"; announce = true }
                saveLocked()
                return Added(open, announce)
            }
        }

        val text = if (m.channel == "email" && m.subject.isNotBlank() && !m.text.startsWith(m.subject)) "${m.subject}\n${m.text}" else line
        val h = Heuristic.heuristic(text)
        if (!h.isRequest && h.score < MAYBE_SCORE) { saveLocked(); return null }
        val r = LocalRequest(
            id = UUID.randomUUID().toString().take(12), channel = m.channel, pkg = m.pkg, chat = m.chat, sender = m.sender,
            subject = m.subject, text = text, receivedAt = m.at, lastAt = m.at, score = h.score,
            status = if (h.isRequest) "new" else "maybe", pcId = null, remindedAt = 0,
            pending = mutableListOf(Pending(m.externalId, m.text, m.at)),
            history = mutableListOf("Caught on the phone (${m.channel})"),
        )
        items.add(0, r)
        trimLocked()
        saveLocked()
        return Added(r, h.isRequest)
    }

    /** A request read from a picture you took or picked: always kept, whatever the score. */
    @Synchronized
    fun addScanned(chat: String, text: String, how: String = "Read from a picture on the phone"): LocalRequest {
        val at = System.currentTimeMillis()
        val r = LocalRequest(
            id = UUID.randomUUID().toString().take(12), channel = "whatsapp", pkg = "com.whatsapp", chat = chat, sender = chat,
            subject = "", text = text, receivedAt = at, lastAt = at, score = Heuristic.heuristic(text).score,
            status = "new", pcId = null, remindedAt = 0,
            pending = mutableListOf(Pending("$SCAN$at", text, at)),
            history = mutableListOf(how),
        )
        items.add(0, r)
        trimLocked()
        saveLocked()
        return r
    }

    @Synchronized
    fun update(id: String, change: (LocalRequest) -> Unit) {
        val r = items.find { it.id == id } ?: return
        change(r)
        saveLocked()
    }

    @Synchronized
    fun remove(id: String) {
        items.removeAll { it.id == id }
        saveLocked()
    }

    /** The user asked to try handing a dead-lettered request to the PC again. */
    @Synchronized
    fun retryDead(id: String) {
        val r = items.find { it.id == id } ?: return
        for (p in r.pending) if (p.dead) { p.dead = false; p.attempts = 0; p.nextTryAt = 0; p.lastError = null }
        r.history.add("Trying to hand to the PC again")
        saveLocked()
    }

    /**
     * Keeps the inbox bounded by dropping only finished requests (replied/closed/
     * dismissed, nothing waiting for the PC), oldest first. Open requests and
     * unacknowledged messages are never silently deleted to make room.
     */
    private fun trimLocked() {
        while (items.size > MAX_ITEMS) {
            val victim = items.lastOrNull {
                it.status in setOf("replied", "closed", "dismissed", "delivered") && it.pending.isEmpty()
            } ?: return
            items.remove(victim)
        }
    }

    /** Set when a damaged inbox file was quarantined at load (kept, and shown in the PC tab). */
    var quarantined: File? = null
        private set

    private fun load() {
        // A damaged file is quarantined (never overwritten by the next save) and the
        // previous good copy is tried; one damaged request does not lose the rest.
        val loaded = AtomicStore.read(file) { text ->
            val o = JSONObject(text)
            val arr = o.optJSONArray("items") ?: JSONArray()
            val good = ArrayList<LocalRequest>()
            val bad = JSONArray()
            for (i in 0 until arr.length()) {
                try { good.add(LocalRequest.from(arr.getJSONObject(i))) }
                catch (e: Exception) { bad.put(arr.opt(i) ?: JSONObject.NULL) }
            }
            if (bad.length() > 0) {
                try {
                    AtomicStore.writeText(
                        File(file.path + ".bad-items-" + System.currentTimeMillis()),
                        bad.toString(),
                    )
                } catch (e: Exception) { /* the main file still holds them */ }
            }
            val s = o.optJSONArray("seen") ?: JSONArray()
            good to (0 until s.length()).mapNotNull { s.optString(it).ifEmpty { null } }
        }
        quarantined = loaded.quarantined
        loaded.value?.let { (good, seenIds) -> items.addAll(good); seen.addAll(seenIds) }
    }

    private fun saveLocked() {
        val o = JSONObject().put("items", JSONArray(items.map { it.toJson() })).put("seen", JSONArray(seen.toList()))
        try { AtomicStore.writeText(file, o.toString()) } catch (e: Exception) { /* next save retries */ }
        for (l in listeners) l()
    }
}
