package com.house.avcourier.companion

/**
 * The phone↔PC protocol, versioned so the two sides can say "update me" instead of
 * misreading each other.
 *
 * Version 1 is what shipped up to v0.1.8: no version was exchanged, a phone send was
 * reported as a bare ok/route, and "opened WhatsApp" counted as delivered.
 * Version 2 adds: the version on every request (X-AVC-Protocol header, and a
 * `protocol` field in /pair, /api/call and /api/sent bodies), the PC's version back
 * (X-AVC-Protocol response header and/or a `protocol` field in /pair and /api/state),
 * distinct send outcomes ([SendState]), and explicit acknowledgements for requests
 * handed over by the phone (see [ForwardPolicy]).
 *
 * A PC that says nothing is a version-1 PC: still usable, but its word on delivery is
 * not taken for more than it is. A PC outside [MIN]..[CURRENT] is refused with a
 * plain upgrade message rather than half-understood.
 */
object Protocol {
    const val CURRENT = 2
    const val MIN = 1
    const val HEADER = "X-AVC-Protocol"
    const val HEADER_MIN = "X-AVC-Protocol-Min"

    enum class Verdict { OK, LEGACY, PC_TOO_NEW, PC_TOO_OLD }

    /** [pc] is the version the PC announced, or null when it announced none (a v1 PC). */
    fun negotiate(pc: Int?): Verdict = when {
        pc == null -> Verdict.LEGACY
        pc > CURRENT -> Verdict.PC_TOO_NEW
        pc < MIN -> Verdict.PC_TOO_OLD
        else -> Verdict.OK
    }

    fun usable(v: Verdict) = v == Verdict.OK || v == Verdict.LEGACY

    fun problem(v: Verdict, pc: Int?): String? = when (v) {
        Verdict.PC_TOO_NEW -> "The PC speaks a newer phone protocol (v$pc) than this app (v$CURRENT). Update AV Courier on this phone."
        Verdict.PC_TOO_OLD -> "The PC speaks an older phone protocol (v$pc) than this app needs (v$MIN+). Update AV Courier on the PC."
        else -> null
    }
}

/**
 * What actually happened to a message this phone was asked to send. Only [SENT] means
 * the message went out; the PC must keep reminding for the other three.
 */
enum class SendState(val wire: String) {
    /** Handed to WhatsApp/Gmail by the notification reply action: it was sent. */
    SENT("sent"),

    /** The chat was opened with the text filled in; nobody has tapped Send yet, as far as anyone knows. */
    OPENED_UNCONFIRMED("opened-unconfirmed"),

    /** Only a "tap to send" notification could be posted; the chat has not even been opened. */
    TAP_TO_SEND_PENDING("tap-to-send-pending"),

    FAILED("failed");

    /** The old ok flag, kept for a v1 PC: true only when the message really was sent. */
    val ok get() = this == SENT

    companion object {
        fun of(wire: String?): SendState? = entries.firstOrNull { it.wire == wire }

        /** The route names this app has always reported, as states. */
        fun ofRoute(route: String): SendState = when (route) {
            "phone-reply" -> SENT
            "phone-opened" -> OPENED_UNCONFIRMED
            "phone-tap-to-send" -> TAP_TO_SEND_PENDING
            else -> FAILED
        }
    }
}

/**
 * When a request caught on the phone may be forgotten here: only when the PC explicitly
 * acknowledges it (an id, or a definitive ignored/duplicate answer). A PC error, a
 * malformed answer or silence keeps it, with backoff, until it is acknowledged or it
 * lands in the dead-letter state — kept and shown, never silently deleted.
 */
object ForwardPolicy {
    const val MAX_ATTEMPTS = 8

    enum class Outcome {
        /** The PC answered with the request's id, or said accepted. */
        ACKED,

        /** The PC definitively will not take it (ignored sender, duplicate): safe to drop. */
        DEFINITIVE,

        /** The PC could not be reached at all: not the request's fault. */
        UNREACHABLE,

        /** The PC answered with an error, or an answer that cannot be understood. */
        REFUSED,
    }

    data class Decision(val drop: Boolean, val countAttempt: Boolean, val retryInMs: Long, val deadLetter: Boolean)

    /** 1m, 2m, 5m, 15m, 30m, then hourly. */
    fun backoffMs(attempts: Int): Long = when {
        attempts <= 1 -> 60_000L
        attempts == 2 -> 2 * 60_000L
        attempts == 3 -> 5 * 60_000L
        attempts == 4 -> 15 * 60_000L
        attempts == 5 -> 30 * 60_000L
        else -> 60 * 60_000L
    }

    /** [attemptsSoFar] is the count before this try. */
    fun decide(outcome: Outcome, attemptsSoFar: Int): Decision = when (outcome) {
        Outcome.ACKED, Outcome.DEFINITIVE -> Decision(drop = true, countAttempt = false, retryInMs = 0, deadLetter = false)
        // Unreachable does not burn attempts: a PC that is off for a week must not
        // dead-letter everything caught meanwhile.
        Outcome.UNREACHABLE -> Decision(drop = false, countAttempt = false, retryInMs = 60_000L, deadLetter = false)
        Outcome.REFUSED -> {
            val attempts = attemptsSoFar + 1
            Decision(
                drop = false,
                countAttempt = true,
                retryInMs = backoffMs(attempts),
                deadLetter = attempts >= MAX_ATTEMPTS,
            )
        }
    }
}
