package com.house.avcourier.companion

import java.io.File
import java.io.FileOutputStream
import java.io.IOException

/**
 * Keeping the phone's own state files (inbox, PC state, send ledger) safe:
 *
 * - a save writes a temp file in the same folder, flushes it to disk, keeps the
 *   previous good copy as `<name>.bak`, then renames over the original — a crash or
 *   flat battery mid-save leaves either the old or the new file, never half of one;
 * - a file that no longer parses is quarantined as `<name>.corrupt-<time>` (kept, so
 *   it can be looked at or recovered by hand) and the `.bak` copy is tried, instead of
 *   silently starting empty and overwriting the evidence on the next save.
 */
object AtomicStore {

    class Loaded<T>(val value: T?, val quarantined: File?, val fromBackup: Boolean)

    /** Writes [bytes] over [file] atomically, keeping the previous contents as `.bak`. */
    @Throws(IOException::class)
    fun write(file: File, bytes: ByteArray) {
        val dir = file.parentFile ?: throw IOException("No folder for ${file.name}")
        dir.mkdirs()
        val tmp = File(dir, file.name + ".tmp")
        FileOutputStream(tmp).use { out ->
            out.write(bytes)
            out.flush()
            try { out.fd.sync() } catch (e: IOException) { /* some filesystems cannot */ }
        }
        if (file.exists()) {
            val bak = File(dir, file.name + ".bak")
            try {
                if (bak.exists()) bak.delete()
                if (!file.renameTo(bak)) file.copyTo(bak, overwrite = true)
            } catch (e: IOException) { /* the new copy still lands below */ }
        }
        if (!tmp.renameTo(file)) {
            // Same-folder rename should not fail; fall back to a copy rather than lose the save.
            tmp.copyTo(file, overwrite = true)
            tmp.delete()
        }
        syncDir(dir)
    }

    fun writeText(file: File, text: String) = write(file, text.toByteArray(Charsets.UTF_8))

    /**
     * Reads and parses [file] with [parse] (which throws on damaged contents). On damage
     * the file is quarantined and `<name>.bak` is tried; [Loaded.value] is null only when
     * neither copy parses.
     */
    fun <T> read(file: File, parse: (String) -> T): Loaded<T> {
        if (!file.exists()) return Loaded(null, null, false)
        var quarantined: File? = null
        try {
            return Loaded(parse(file.readText(Charsets.UTF_8)), null, false)
        } catch (e: Exception) {
            quarantined = quarantine(file)
        }
        val bak = File(file.path + ".bak")
        if (bak.exists()) {
            try {
                val v = parse(bak.readText(Charsets.UTF_8))
                // Put the good copy back in place so the next save builds on it.
                try { bak.copyTo(file, overwrite = true) } catch (e: IOException) { /* read still worked */ }
                return Loaded(v, quarantined, true)
            } catch (e: Exception) {
                quarantine(bak)
            }
        }
        return Loaded(null, quarantined, false)
    }

    /** Moves [file] aside as `<name>.corrupt-<time>`; returns where it went, or null. */
    fun quarantine(file: File): File? {
        if (!file.exists()) return null
        val stamp = System.currentTimeMillis()
        var dest = File(file.path + ".corrupt-$stamp")
        var n = 1
        while (dest.exists()) dest = File(file.path + ".corrupt-$stamp-${n++}")
        return try {
            if (file.renameTo(dest)) dest
            else { file.copyTo(dest); file.delete(); dest }
        } catch (e: Exception) {
            null // leave the original where it is rather than delete it
        }
    }

    private fun syncDir(dir: File) {
        try {
            java.io.RandomAccessFile(dir, "r").use { it.fd.sync() }
        } catch (e: Exception) { /* not supported everywhere */ }
    }
}
