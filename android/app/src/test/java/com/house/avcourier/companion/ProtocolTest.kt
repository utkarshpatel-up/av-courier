package com.house.avcourier.companion

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class ProtocolTest {
    @Test fun negotiation() {
        assertEquals(Protocol.Verdict.LEGACY, Protocol.negotiate(null)) // a v1 PC announces nothing
        assertEquals(Protocol.Verdict.OK, Protocol.negotiate(1))
        assertEquals(Protocol.Verdict.OK, Protocol.negotiate(Protocol.CURRENT))
        assertEquals(Protocol.Verdict.PC_TOO_NEW, Protocol.negotiate(Protocol.CURRENT + 1))
        assertEquals(Protocol.Verdict.PC_TOO_OLD, Protocol.negotiate(0))
        assertTrue(Protocol.usable(Protocol.Verdict.LEGACY))
        assertFalse(Protocol.usable(Protocol.Verdict.PC_TOO_NEW))
        assertTrue(Protocol.problem(Protocol.Verdict.PC_TOO_NEW, 99)!!.contains("Update AV Courier on this phone"))
        assertTrue(Protocol.problem(Protocol.Verdict.PC_TOO_OLD, 0)!!.contains("Update AV Courier on the PC"))
        assertNull(Protocol.problem(Protocol.Verdict.OK, Protocol.CURRENT))
    }

    @Test fun sendStatesAreDistinctAndOnlySentIsOk() {
        assertEquals("sent", SendState.SENT.wire)
        assertEquals("opened-unconfirmed", SendState.OPENED_UNCONFIRMED.wire)
        assertEquals("tap-to-send-pending", SendState.TAP_TO_SEND_PENDING.wire)
        assertEquals("failed", SendState.FAILED.wire)
        assertTrue(SendState.SENT.ok)
        assertFalse(SendState.OPENED_UNCONFIRMED.ok)
        assertFalse(SendState.TAP_TO_SEND_PENDING.ok)
        assertFalse(SendState.FAILED.ok)
        assertEquals(SendState.SENT, SendState.ofRoute("phone-reply"))
        assertEquals(SendState.OPENED_UNCONFIRMED, SendState.ofRoute("phone-opened"))
        assertEquals(SendState.TAP_TO_SEND_PENDING, SendState.ofRoute("phone-tap-to-send"))
        assertEquals(SendState.FAILED, SendState.ofRoute("phone"))
        assertEquals(SendState.OPENED_UNCONFIRMED, SendState.of("opened-unconfirmed"))
        assertNull(SendState.of("delivered"))
        assertNull(SendState.of(null))
    }

    @Test fun senderOutcomeKeepsStateAndRoute() {
        val opened = Sender.Outcome(SendState.OPENED_UNCONFIRMED, "phone-opened")
        assertFalse(opened.ok)
        assertEquals(SendState.OPENED_UNCONFIRMED, opened.state)
        assertTrue(Sender.Outcome(SendState.SENT, "phone-reply").ok)
    }

    @Test fun pendingIsDroppedOnlyOnExplicitAck() {
        assertTrue(ForwardPolicy.decide(ForwardPolicy.Outcome.ACKED, 0).drop)
        assertTrue(ForwardPolicy.decide(ForwardPolicy.Outcome.DEFINITIVE, 3).drop)

        val unreachable = ForwardPolicy.decide(ForwardPolicy.Outcome.UNREACHABLE, 7)
        assertFalse(unreachable.drop)
        assertFalse(unreachable.countAttempt) // a PC that is off must not burn attempts
        assertFalse(unreachable.deadLetter)

        val refused = ForwardPolicy.decide(ForwardPolicy.Outcome.REFUSED, 0)
        assertFalse(refused.drop)
        assertTrue(refused.countAttempt)
        assertEquals(60_000L, refused.retryInMs)
        assertFalse(refused.deadLetter)

        // Backoff grows, then caps.
        assertTrue(ForwardPolicy.backoffMs(2) > ForwardPolicy.backoffMs(1))
        assertTrue(ForwardPolicy.backoffMs(5) > ForwardPolicy.backoffMs(3))
        assertEquals(ForwardPolicy.backoffMs(6), ForwardPolicy.backoffMs(20))

        // Repeated refusals dead-letter: kept, not dropped.
        val last = ForwardPolicy.decide(ForwardPolicy.Outcome.REFUSED, ForwardPolicy.MAX_ATTEMPTS - 1)
        assertTrue(last.deadLetter)
        assertFalse(last.drop)
    }
}
