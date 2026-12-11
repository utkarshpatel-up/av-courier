package com.house.avcourier.companion

import androidx.core.app.NotificationCompat
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Before
import org.junit.Test

class ReplyActionsTest {
    private fun stored(pkg: String): ReplyActions.Stored {
        // The action itself is never used here, only which app it came from; building a
        // real one needs Android's Bundle, which unit tests only stub.
        val unsafe = sun.misc.Unsafe::class.java.getDeclaredField("theUnsafe")
            .apply { isAccessible = true }.get(null) as sun.misc.Unsafe
        val action = unsafe.allocateInstance(NotificationCompat.Action::class.java) as NotificationCompat.Action
        return ReplyActions.Stored(action, pkg, 1L)
    }

    @Before fun setUp() = ReplyActions.clearForTest()
    @After fun tearDown() = ReplyActions.clearForTest()

    @Test fun whatsappAndBusinessAreKeyedApart() {
        ReplyActions.putForTest("whatsapp", "Ravi", stored("com.whatsapp"))
        ReplyActions.putForTest("whatsapp", "Ravi", stored("com.whatsapp.w4b"))

        assertEquals("com.whatsapp", ReplyActions.get("whatsapp", "Ravi", "com.whatsapp")!!.pkg)
        assertEquals("com.whatsapp.w4b", ReplyActions.get("whatsapp", "ravi ", "com.whatsapp.w4b")!!.pkg)
        // Unknown app + both present: no safe guess, so no reply action.
        assertNull(ReplyActions.get("whatsapp", "Ravi"))
        assertNull(ReplyActions.packageFor("whatsapp", "Ravi"))

        // Forgetting one app's action leaves the other, and then it is unambiguous.
        ReplyActions.forget("whatsapp", "Ravi", "com.whatsapp.w4b")
        assertEquals("com.whatsapp", ReplyActions.get("whatsapp", "Ravi")!!.pkg)
    }

    @Test fun singleAppChatIsUnambiguous() {
        ReplyActions.putForTest("whatsapp", "Mehul", stored("com.whatsapp.w4b"))
        assertEquals("com.whatsapp.w4b", ReplyActions.packageFor("whatsapp", "Mehul"))
        assertNull(ReplyActions.get("whatsapp", "Mehul", "com.whatsapp"))
        assertNull(ReplyActions.get("whatsapp", "Nobody"))
    }

    @Test fun keysIncludeThePackage() {
        assertNotEquals(
            ReplyActions.key("whatsapp", "Ravi", "com.whatsapp"),
            ReplyActions.key("whatsapp", "Ravi", "com.whatsapp.w4b"),
        )
        assertEquals("whatsapp|ravi", ReplyActions.legacyKey("whatsapp", " Ravi"))
    }
}
