package com.house.avcourier.companion

/**
 * Which PC addresses this phone may be paired with, and how a pairing link is read.
 *
 * A pairing link can arrive from anywhere (a web page can open avcourier://pair), so
 * nothing in it is trusted: the scheme and authority must be exactly right, there is no
 * userinfo, path, fragment or embedded port, and every host must be loopback, private,
 * link-local or Tailscale (100.64.0.0/10, fd7a:115c:a1e0::/48) — or a name that can only
 * mean one of those (localhost, *.local, *.ts.net). A public address is refused, so a
 * link cannot point the phone (and its token) at a server on the internet.
 * The user still confirms the hosts on screen before pairing starts (MainActivity).
 */
object Hosts {
    const val DEFAULT_PORT = 8765
    const val MAX_HOSTS = 8

    /** A pairing offer that passed validation; shown to the user before anything is sent. */
    data class Offer(val hosts: List<String>, val port: Int, val code: String)

    sealed class Parsed {
        data class Ok(val offer: Offer) : Parsed()
        data class Bad(val reason: String) : Parsed()
    }

    private fun ipv4Parts(h: String): List<Int>? {
        val parts = h.split('.')
        if (parts.size != 4) return null
        return parts.map { p ->
            // No leading zeros ("010.0.0.1" is octal to some parsers), no signs, no hex.
            if (p.isEmpty() || p.length > 3 || !p.all { it.isDigit() } || (p.length > 1 && p[0] == '0')) return null
            p.toInt().takeIf { it <= 255 } ?: return null
        }
    }

    private fun isPrivateV4(o: List<Int>): Boolean = when {
        o[0] == 127 -> true // loopback
        o[0] == 10 -> true
        o[0] == 172 && o[1] in 16..31 -> true
        o[0] == 192 && o[1] == 168 -> true
        o[0] == 169 && o[1] == 254 -> true // link-local
        o[0] == 100 && o[1] in 64..127 -> true // Tailscale / carrier-grade NAT
        else -> false
    }

    /** IPv6 without brackets: ::1, unique-local fc00::/7 (incl. Tailscale), link-local fe80::/10. */
    private fun isPrivateV6(h: String): Boolean {
        if (!h.contains(':') || h.contains('%')) return false // no zone ids
        // Expand "::" once; every group must be 1-4 hex digits (an embedded IPv4 tail is refused).
        val halves = h.split("::")
        if (halves.size > 2) return false
        fun groups(s: String): List<Int>? =
            if (s.isEmpty()) emptyList()
            else s.split(':').map { g ->
                if (g.isEmpty() || g.length > 4 || !g.all { it in '0'..'9' || it in 'a'..'f' || it in 'A'..'F' }) return null
                g.toInt(16)
            }
        val left = groups(halves[0]) ?: return false
        val right = if (halves.size == 2) groups(halves[1]) ?: return false else emptyList()
        val total = if (halves.size == 2) {
            if (left.size + right.size > 7) return false
            left + List(8 - left.size - right.size) { 0 } + right
        } else {
            if (left.size != 8) return false
            left
        }
        if (total.all { it == 0 }) return false // :: is not a PC
        if (total.dropLast(1).all { it == 0 } && total.last() == 1) return true // ::1
        val first = total[0]
        return first in 0xfc00..0xfdff || first in 0xfe80..0xfebf
    }

    private val NAME = Regex("""[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*""")

    /**
     * One host as typed or as it arrived in a link, cleaned up (lowercase, IPv6 bracketed),
     * or null when it is not an address this phone may pair with.
     */
    fun clean(raw: String?): String? {
        var h = raw?.trim()?.lowercase() ?: return null
        if (h.isEmpty() || h.length > 253) return null
        if (h.any { it.isWhitespace() || it in "/?#@\\%_~!$&'()*+,;=<>\u0000" }) return null
        if (h.startsWith("[") || h.endsWith("]")) {
            if (!(h.startsWith("[") && h.endsWith("]"))) return null
            val inside = h.substring(1, h.length - 1)
            return if (isPrivateV6(inside)) "[$inside]" else null
        }
        if (h.contains(':')) return null // embedded port, or unbracketed IPv6
        if (h.endsWith(".")) h = h.dropLast(1)
        ipv4Parts(h)?.let { return if (isPrivateV4(it)) h else null }
        if (h.all { it.isDigit() || it == '.' }) return null // a mangled IP number, not a name
        if (!NAME.matches(h)) return null
        // Names only where they cannot resolve to the public internet by themselves:
        // this phone, mDNS on the local network, Tailscale MagicDNS.
        return if (h == "localhost" || h.endsWith(".local") || h.endsWith(".ts.net")) h else null
    }

    fun isAllowed(raw: String?) = clean(raw) != null

    /** The host as it goes in a URL (already bracketed when IPv6). */
    fun urlHost(host: String) = clean(host) ?: host

    fun validPort(port: Int) = port in 1..65535

    /** Hosts typed by hand (comma separated) or from a link: all must be allowed. */
    fun offer(hosts: List<String>, port: Int, code: String): Parsed {
        if (!validPort(port)) return Parsed.Bad("That port is not a port (1–65535).")
        if (hosts.isEmpty()) return Parsed.Bad("The code has no PC address. Type the code instead.")
        if (hosts.size > MAX_HOSTS) return Parsed.Bad("That code lists too many PC addresses.")
        val cleaned = ArrayList<String>()
        for (h in hosts) {
            val c = clean(h) ?: return Parsed.Bad(
                "“${h.trim().take(60)}” is not a private, local or Tailscale address, so this phone will not pair with it.",
            )
            if (c !in cleaned) cleaned.add(c)
        }
        val digits = code.trim()
        if (digits.length != 6 || !digits.all { it.isDigit() }) return Parsed.Bad("The pairing code is the 6 digits shown on the PC.")
        return Parsed.Ok(Offer(cleaned, port, digits))
    }

    private fun decode(s: String): String? {
        // Percent-decoding for query values only, strict: a bad escape is a bad link.
        val out = StringBuilder()
        var i = 0
        while (i < s.length) {
            when (val ch = s[i]) {
                '%' -> {
                    if (i + 2 >= s.length) return null
                    val hex = s.substring(i + 1, i + 3)
                    if (!hex.all { it in '0'..'9' || it in 'a'..'f' || it in 'A'..'F' }) return null
                    out.append(hex.toInt(16).toChar()); i += 3
                }
                '+' -> { out.append(' '); i++ }
                else -> { out.append(ch); i++ }
            }
        }
        return out.toString()
    }

    /**
     * avcourier://pair?h=192.168.1.20,100.64.0.4&p=8765&c=123456 — read by hand rather than
     * with a lenient URI parser, so userinfo, paths, fragments, duplicate or unknown
     * parameters and embedded ports are refused instead of quietly reinterpreted.
     */
    fun parseLink(raw: String?): Parsed {
        val s = raw?.trim() ?: return Parsed.Bad("That is not an AV Courier pairing code.")
        if (s.length > 1024 || s.any { it.isWhitespace() || it < ' ' }) return Parsed.Bad("That is not an AV Courier pairing code.")
        val prefix = "avcourier://pair"
        if (!s.startsWith(prefix, ignoreCase = true)) return Parsed.Bad("That is not an AV Courier pairing code.")
        val rest = s.substring(prefix.length)
        if (rest.contains('#')) return Parsed.Bad("That pairing code has extra parts this phone will not follow.")
        val q = when {
            rest.startsWith("?") -> rest.substring(1)
            rest.startsWith("/?") -> rest.substring(2)
            else -> return Parsed.Bad("That is not an AV Courier pairing code.")
        }
        val params = HashMap<String, String>()
        for (part in q.split('&')) {
            if (part.isEmpty()) return Parsed.Bad("That pairing code is damaged.")
            val eq = part.indexOf('=')
            if (eq <= 0) return Parsed.Bad("That pairing code is damaged.")
            val k = part.substring(0, eq)
            if (k !in setOf("h", "p", "c")) return Parsed.Bad("That pairing code has parts this phone does not understand.")
            if (params.put(k, decode(part.substring(eq + 1)) ?: return Parsed.Bad("That pairing code is damaged.")) != null) {
                return Parsed.Bad("That pairing code repeats a part, so it is not trusted.")
            }
        }
        val hosts = (params["h"] ?: "").split(',').map { it.trim() }.filter { it.isNotEmpty() }
        val portText = params["p"]
        val port = if (portText == null) DEFAULT_PORT
            else portText.toIntOrNull()?.takeIf { portText.all { c -> c.isDigit() } }
                ?: return Parsed.Bad("That pairing code has a bad port.")
        return offer(hosts, port, params["c"] ?: "")
    }
}
