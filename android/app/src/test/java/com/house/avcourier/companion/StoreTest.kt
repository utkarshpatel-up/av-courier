package com.house.avcourier.companion

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File

class StoreTest {
    @get:Rule val tmp = TemporaryFolder()

    @Test fun atomicWriteKeepsPreviousCopy() {
        val f = File(tmp.root, "state.json")
        AtomicStore.writeText(f, """{"v":1}""")
        AtomicStore.writeText(f, """{"v":2}""")
        assertEquals("""{"v":2}""", f.readText())
        assertEquals("""{"v":1}""", File(f.path + ".bak").readText())
        assertFalse(File(f.path + ".tmp").exists())
    }

    @Test fun corruptFileIsQuarantinedAndBackupRestored() {
        val f = File(tmp.root, "inbox.json")
        AtomicStore.writeText(f, """{"v":1}""")
        AtomicStore.writeText(f, """{"v":2}""")
        f.writeText("{not json") // damaged main copy
        val loaded = AtomicStore.read(f) { JSONObject(it).getInt("v") }
        assertEquals(1, loaded.value)
        assertTrue(loaded.fromBackup)
        assertNotNull(loaded.quarantined)
        assertTrue(loaded.quarantined!!.exists())
        assertEquals("{not json", loaded.quarantined!!.readText()) // kept, not overwritten
        assertEquals("""{"v":1}""", f.readText()) // good copy back in place
    }

    @Test fun corruptFileWithNoBackupIsKeptAside() {
        val f = File(tmp.root, "inbox.json")
        f.writeText("garbage")
        val loaded = AtomicStore.read(f) { JSONObject(it) }
        assertNull(loaded.value)
        assertNotNull(loaded.quarantined)
        assertEquals("garbage", loaded.quarantined!!.readText())
        assertFalse(f.exists())
    }

    @Test fun missingFileReadsAsNothing() {
        val loaded = AtomicStore.read(File(tmp.root, "nope.json")) { JSONObject(it) }
        assertNull(loaded.value)
        assertNull(loaded.quarantined)
    }

    @Test fun sendLedgerDedupesAcrossProcessDeath() {
        val first = SendLedger(tmp.root)
        assertNull(first.claim("abc")) // this process owns the send
        assertNotNull(first.claim("abc")) // a replay in the same process
        first.finish("abc", SendState.OPENED_UNCONFIRMED, "phone-opened", null)
        assertEquals(1, first.unreported().size)

        // A new process over the same folder: the id is still handled, with its outcome.
        val second = SendLedger(tmp.root)
        val existing = second.claim("abc")
        assertNotNull(existing)
        assertEquals(SendState.OPENED_UNCONFIRMED, existing!!.state)
        assertEquals("phone-opened", existing.route)
        assertFalse(existing.reported)

        second.markReported("abc")
        assertTrue(SendLedger(tmp.root).unreported().isEmpty())
    }

    @Test fun claimedButUnfinishedSendSurvivesAsUnknown() {
        SendLedger(tmp.root).claim("xyz", now = 1000)
        val reloaded = SendLedger(tmp.root)
        val e = reloaded.claim("xyz")
        assertNotNull(e)
        assertNull(e!!.state) // outcome unknown: caller reports opened-unconfirmed, never resends
        assertEquals(1000L, e.at)
    }

    @Test fun markSentAndSentElsewhere() {
        val ledger = SendLedger(tmp.root)
        ledger.claim("a")
        ledger.finish("a", SendState.TAP_TO_SEND_PENDING, "phone-tap-to-send", null)
        ledger.markReported("a")
        assertTrue(ledger.markSent("a"))
        val e = ledger.get("a")!!
        assertEquals(SendState.SENT, e.state)
        assertFalse(e.reported) // the PC must hear about the change

        ledger.noteSentElsewhere("b")
        assertEquals(SendState.SENT, ledger.claim("b")!!.state)
        assertFalse(ledger.markSent("missing"))
    }

    @Test fun sendLedgerDedupesPerAttemptSoForcedRetrySends() {
        val ledger = SendLedger(tmp.root)
        assertNull(ledger.claim("abc", attempt = 1))
        ledger.finish("abc", SendState.OPENED_UNCONFIRMED, "phone-opened", null, attempt = 1)
        assertNotNull(ledger.claim("abc", attempt = 1)) // replay of attempt 1: never resend
        // A forced retry is a new attempt of the same id: it must send.
        assertNull(ledger.claim("abc", attempt = 2))
        ledger.finish("abc", SendState.SENT, "phone-reply", null, attempt = 2)
        assertEquals(SendState.SENT, ledger.get("abc", 2)!!.state)
        assertEquals(SendState.OPENED_UNCONFIRMED, ledger.get("abc", 1)!!.state)
        assertEquals(2, ledger.latest("abc")!!.attempt)
        // Attempt survives a reload, and reporting is per attempt.
        val reloaded = SendLedger(tmp.root)
        assertNotNull(reloaded.claim("abc", attempt = 2))
        reloaded.markReported("abc", 2)
        assertEquals(1, reloaded.unreported().size) // attempt 1 still unreported
        assertEquals(1, reloaded.unreported()[0].attempt)
    }

    @Test fun pendingJsonRoundTripsWithRetryState() {
        val p = Pending("id1", "hello", 42, attempts = 3, nextTryAt = 99, lastError = "refused", dead = true)
        val back = Pending.from(p.toJson())
        assertEquals("id1", back.externalId)
        assertEquals(3, back.attempts)
        assertEquals(99L, back.nextTryAt)
        assertEquals("refused", back.lastError)
        assertTrue(back.dead)

        // An old saved pending (no retry fields) still loads.
        val old = Pending.from(JSONObject("""{"externalId":"x","text":"t","at":1}"""))
        assertEquals(0, old.attempts)
        assertFalse(old.dead)
    }
}
