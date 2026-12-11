package com.house.avcourier.companion

import android.service.notification.StatusBarNotification
import androidx.core.app.NotificationCompat
import java.util.concurrent.ConcurrentHashMap

/**
 * The "Reply" button of the latest notification from each chat. Filling it in
 * sends a message from the phone's own WhatsApp without opening it.
 * These live in memory only (Android cannot store them), so after the phone
 * restarts a chat needs a new message before it can be answered this way;
 * until then replies open the chat with the text filled in.
 *
 * Keyed by app as well as chat: the same person can be a chat in WhatsApp and in
 * WhatsApp Business, and answering from the wrong account is worse than opening
 * the chat. When the caller does not know which app a chat belongs to and both
 * have a reply action for it, there is no safe guess and none is offered.
 */
object ReplyActions {
    class Stored(val action: NotificationCompat.Action, val pkg: String, val at: Long)

    private val actions = ConcurrentHashMap<String, Stored>()

    /** The apps a channel's chats can live in. */
    fun packagesFor(channel: String): List<String> = when (channel) {
        "whatsapp" -> listOf("com.whatsapp", "com.whatsapp.w4b")
        "email" -> listOf(NotificationParser.GMAIL)
        else -> emptyList()
    }

    fun key(channel: String, chat: String, pkg: String?) = "$channel|${pkg.orEmpty()}|${chat.trim().lowercase()}"

    /** The pre-package key, still read for stored phone numbers. */
    fun legacyKey(channel: String, chat: String) = "$channel|${chat.trim().lowercase()}"

    fun remember(sbn: StatusBarNotification, channel: String, chat: String) {
        val n = sbn.notification ?: return
        val k = key(channel, chat, sbn.packageName)
        NotificationParser.waNumber(sbn)?.let { App.instance.prefs.setNumber(k, it) }
        val candidates = mutableListOf<NotificationCompat.Action>()
        for (i in 0 until NotificationCompat.getActionCount(n)) NotificationCompat.getAction(n, i)?.let { candidates.add(it) }
        candidates.addAll(NotificationCompat.WearableExtender(n).actions)
        val reply = candidates.firstOrNull { a -> a.actionIntent != null && a.remoteInputs?.any { it.allowFreeFormInput } == true }
            ?: return
        actions[k] = Stored(reply, sbn.packageName, System.currentTimeMillis())
    }

    /**
     * The stored reply for a chat. With [pkg] known, only that app's action counts.
     * Without it, the action is offered only when exactly one app has one for the chat.
     */
    fun get(channel: String, chat: String, pkg: String? = null): Stored? {
        if (!pkg.isNullOrBlank()) return actions[key(channel, chat, pkg)]
        val found = packagesFor(channel).mapNotNull { actions[key(channel, chat, it)] }
        return found.singleOrNull()
    }

    fun forget(channel: String, chat: String, pkg: String? = null) {
        if (!pkg.isNullOrBlank()) actions.remove(key(channel, chat, pkg))
        else packagesFor(channel).forEach { actions.remove(key(channel, chat, it)) }
    }

    /** Which WhatsApp (normal or Business) a chat was last seen in, when that is unambiguous. */
    fun packageFor(channel: String, chat: String): String? = get(channel, chat)?.pkg

    /** Test seam: forget everything (the map is process-wide). */
    internal fun clearForTest() = actions.clear()

    internal fun putForTest(channel: String, chat: String, stored: Stored) {
        actions[key(channel, chat, stored.pkg)] = stored
    }
}
