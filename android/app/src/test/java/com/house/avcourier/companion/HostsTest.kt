package com.house.avcourier.companion

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class HostsTest {
    @Test fun privateLocalAndTailscaleHostsAreAllowed() {
        for (h in listOf(
            "192.168.1.20", "10.0.0.4", "172.16.0.9", "172.31.255.1", "127.0.0.1", "169.254.3.4",
            "100.64.0.4", "100.127.255.254", "localhost", "office-pc.local", "pc.tail1234.ts.net",
            "[::1]", "[fd7a:115c:a1e0::1]", "[fe80::1]", "[fc00::5]",
        )) assertEquals(h, h, Hosts.clean(h))
        assertEquals("192.168.1.20", Hosts.clean(" 192.168.1.20 "))
        assertEquals("[fd00::1]", Hosts.clean("[FD00::1]"))
    }

    @Test fun publicAndMalformedHostsAreRefused() {
        for (h in listOf(
            "8.8.8.8", "1.2.3.4", "172.32.0.1", "100.128.0.1", "100.63.0.1", "0.0.0.0",
            "example.com", "evil.ts.net.evil.com", "notlocal", "192.168.1.20:8765",
            "user@192.168.1.20", "192.168.1.20/path", "192.168.1.20#frag", "010.0.0.1",
            "0x7f.0.0.1", "999.1.1.1", "192.168.1", "::1", "[2001:4860:4860::8888]",
            "[fe80::1%eth0]", "[::]", "", "  ", "ho st.local", "-bad.local", "a_b.local",
        )) assertNull(h, Hosts.clean(h))
    }

    @Test fun pairingLinksAreReadStrictly() {
        val ok = Hosts.parseLink("avcourier://pair?h=192.168.1.20%2C100.64.0.4&p=8765&c=123456")
        assertTrue(ok is Hosts.Parsed.Ok)
        ok as Hosts.Parsed.Ok
        assertEquals(listOf("192.168.1.20", "100.64.0.4"), ok.offer.hosts)
        assertEquals(8765, ok.offer.port)
        assertEquals("123456", ok.offer.code)

        // The PC's own QR form (hosts comma-joined, then percent-encoded).
        assertTrue(Hosts.parseLink("avcourier://pair?h=192.168.1.20%2C10.0.0.4&p=8765&c=000001") is Hosts.Parsed.Ok)
        // No port: the default.
        assertEquals(Hosts.DEFAULT_PORT, (Hosts.parseLink("avcourier://pair?h=10.0.0.4&c=123456") as Hosts.Parsed.Ok).offer.port)
    }

    @Test fun hostilePairingLinksAreRefused() {
        for (link in listOf(
            "avcourier://pair?h=8.8.8.8&p=8765&c=123456", // public host
            "avcourier://pair@evil.example?h=192.168.1.20&c=123456", // userinfo
            "avcourier://pair:8765?h=192.168.1.20&c=123456", // embedded port in authority
            "avcourier://pair/extra?h=192.168.1.20&c=123456", // path
            "avcourier://pair?h=192.168.1.20&c=123456#x", // fragment
            "avcourier://pair?h=192.168.1.20&h=10.0.0.4&c=123456", // repeated parameter
            "avcourier://pair?h=192.168.1.20&c=123456&next=https://evil.example", // unknown parameter
            "avcourier://pair?h=192.168.1.20%3A9999&c=123456", // embedded port in host
            "avcourier://pair?h=192.168.1.20&p=99999&c=123456", // bad port
            "avcourier://pair?h=192.168.1.20&p=abc&c=123456",
            "avcourier://pair?h=192.168.1.20&c=12345", // short code
            "avcourier://pair?h=192.168.1.20&c=12345a",
            "avcourier://pair?c=123456", // no hosts
            "https://pair?h=192.168.1.20&c=123456",
            "avcourier://pair?h=%zz&c=123456",
            "",
        )) assertTrue(link, Hosts.parseLink(link) is Hosts.Parsed.Bad)
    }

    @Test fun manualOffersAreValidatedTheSameWay() {
        assertTrue(Hosts.offer(listOf("192.168.1.20"), 8765, "123456") is Hosts.Parsed.Ok)
        assertTrue(Hosts.offer(listOf("8.8.8.8"), 8765, "123456") is Hosts.Parsed.Bad)
        assertTrue(Hosts.offer(listOf("192.168.1.20"), 0, "123456") is Hosts.Parsed.Bad)
        assertTrue(Hosts.offer(emptyList(), 8765, "123456") is Hosts.Parsed.Bad)
        assertTrue(Hosts.offer(List(9) { "10.0.0.$it" }, 8765, "123456") is Hosts.Parsed.Bad)
        // Duplicates collapse.
        val ok = Hosts.offer(listOf("10.0.0.4", "10.0.0.4"), 8765, "123456") as Hosts.Parsed.Ok
        assertEquals(listOf("10.0.0.4"), ok.offer.hosts)
    }
}
