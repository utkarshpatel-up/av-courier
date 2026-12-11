package com.house.avcourier.companion

import org.json.JSONArray
import org.json.JSONObject
import java.io.File

/**
 * Every message the PC asked this phone to send, remembered on disk by its send id.
 *
 * The PC replays waiting sends to a reconnecting phone, and this phone's process can
 * die at any point, so "already handled" cannot live in memory: a replayed id is
 * answered from here (the same outcome reported again) instead of sending twice.
 * An id is claimed on disk *before* the send is attempted; if the process dies
 * mid-send the claim remains with no outcome, and a replay reports
 * opened-unconfirmed ("check the chat") rather than risking a second copy.
 *
 * [Entry.reported] stays false until the PC acknowledges the outcome report, so an
 * outcome the PC never heard about is reported again on the next connection.
 */
class SendLedger(dir: File) {
    class Entry(
        val id: String,
        var state: SendState?, // null = claimed, outcome not known yet
        var route: String,
        var error: String?,
        val at: Long,
        var reported: Boolean,
    ) {
        fun toJson() = JSONObject()
            .put("id", id).put("state", state?.wire ?: JSONObject.NULL).put("route", route)
            .put("error", error ?: JSONObject.NULL).put("at", at).put("reported", reported)

        companion object {
            fun from(o: JSONObject) = Entry(
                id = o.getString("id"),
                state = if (o.isNull("state")) null else SendState.of(o.optString("state")),
                route = o.optString("route", "phone"),
                error = if (o.isNull("error")) null else o.optString("error").ifEmpty { null },
                at = o.optLong("at"),
                reported = o.optBoolean("reported"),
            )
        }
    }

    private val file = File(dir, "send-ledger.json")
    private val entries = LinkedHashMap<String, Entry>()

    /** Set when a damaged ledger had to be quarantined at load (shown, not hidden). */
    var quarantined: File? = null
        private set

    init {
        val loaded = AtomicStore.read(file) { text ->
            val arr = JSONObject(text).optJSONArray("sends") ?: JSONArray()
            (0 until arr.length()).mapNotNull { i -> try { Entry.from(arr.getJSONObject(i)) } catch (e: Exception) { null } }
        }
        quarantined = loaded.quarantined
        loaded.value?.forEach { entries[it.id] = it }
    }

    @Synchronized
    fun get(id: String): Entry? = entries[id]

    /**
     * Claims [id] for sending. Returns the existing entry when this id was already
     * claimed/handled (do not send again), or null when the caller now owns the send.
     */
    @Synchronized
    fun claim(id: String, now: Long = System.currentTimeMillis()): Entry? {
        entries[id]?.let { return it }
        entries[id] = Entry(id, null, "phone", null, now, reported = false)
        saveLocked()
        return null
    }

    @Synchronized
    fun finish(id: String, state: SendState, route: String, error: String?) {
        val e = entries[id] ?: Entry(id, null, route, null, System.currentTimeMillis(), false).also { entries[id] = it }
        e.state = state; e.route = route; e.error = error; e.reported = false
        saveLocked()
    }

    /** The user says the tap-to-send/opened message did go out. */
    @Synchronized
    fun markSent(id: String): Boolean {
        val e = entries[id] ?: return false
        if (e.state == SendState.SENT) return true
        e.state = SendState.SENT; e.error = null; e.reported = false
        saveLocked()
        return true
    }

    /** Another phone sent this one (the PC broadcasts "sent"): never send it here too. */
    @Synchronized
    fun noteSentElsewhere(id: String) {
        if (entries.containsKey(id)) return
        entries[id] = Entry(id, SendState.SENT, "phone", null, System.currentTimeMillis(), reported = true)
        saveLocked()
    }

    @Synchronized
    fun markReported(id: String) {
        entries[id]?.let { if (!it.reported) { it.reported = true; saveLocked() } }
    }

    /** Outcomes the PC has not acknowledged yet (claimed-but-unknown ones included). */
    @Synchronized
    fun unreported(): List<Entry> = entries.values.filter { !it.reported }

    private fun saveLocked() {
        // Keep the ledger bounded, but never prune an outcome the PC has not heard:
        // oldest acknowledged entries go first.
        while (entries.size > MAX) {
            val victim = entries.values.firstOrNull { it.reported } ?: break
            entries.remove(victim.id)
        }
        try {
            AtomicStore.writeText(file, JSONObject().put("sends", JSONArray(entries.values.map { it.toJson() })).toString())
        } catch (e: Exception) { /* in-memory copy still dedupes this run */ }
    }

    companion object { const val MAX = 1000 }
}
