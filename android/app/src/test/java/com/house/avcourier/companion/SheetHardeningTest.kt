package com.house.avcourier.companion

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.util.zip.ZipEntry
import java.util.zip.ZipOutputStream

class SheetHardeningTest {
    private fun xlsx(parts: Map<String, String>): ByteArray {
        val out = ByteArrayOutputStream()
        ZipOutputStream(out).use { z ->
            for ((name, text) in parts) {
                z.putNextEntry(ZipEntry(name))
                z.write(text.toByteArray())
                z.closeEntry()
            }
        }
        return out.toByteArray()
    }

    private fun workbook(sheetXml: String, extra: Map<String, String> = emptyMap()) = xlsx(
        mapOf(
            "xl/workbook.xml" to """<?xml version="1.0"?><workbook xmlns:r="urn:r"><sheets><sheet name="S" sheetId="1" r:id="rId1"/></sheets></workbook>""",
            "xl/_rels/workbook.xml.rels" to """<?xml version="1.0"?><Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>""",
            "xl/worksheets/sheet1.xml" to sheetXml,
        ) + extra,
    )

    private fun sheet(rows: String) = """<?xml version="1.0"?><worksheet><sheetData>$rows</sheetData></worksheet>"""

    /** A zip holding the same stored entry twice, with a minimal central directory. */
    private fun duplicateEntryZip(name: String, text: String): ByteArray {
        val nameBytes = name.toByteArray()
        val data = text.toByteArray()
        val crc = java.util.zip.CRC32().apply { update(data) }.value
        val out = ByteArrayOutputStream()
        fun u16(v: Int) { out.write(v and 0xff); out.write(v shr 8 and 0xff) }
        fun u32(v: Long) { u16((v and 0xffff).toInt()); u16((v shr 16 and 0xffff).toInt()) }
        val offsets = ArrayList<Int>()
        repeat(2) {
            offsets.add(out.size())
            u32(0x04034b50); u16(20); u16(0); u16(0); u16(0); u16(0)
            u32(crc); u32(data.size.toLong()); u32(data.size.toLong())
            u16(nameBytes.size); u16(0); out.write(nameBytes); out.write(data)
        }
        val cdStart = out.size()
        for (offset in offsets) {
            u32(0x02014b50); u16(20); u16(20); u16(0); u16(0); u16(0); u16(0)
            u32(crc); u32(data.size.toLong()); u32(data.size.toLong())
            u16(nameBytes.size); u16(0); u16(0); u16(0); u16(0); u32(0); u32(offset.toLong())
            out.write(nameBytes)
        }
        u32(0x06054b50); u16(0); u16(0); u16(2); u16(2)
        u32((out.size() - cdStart).toLong()); u32(cdStart.toLong()); u16(0)
        return out.toByteArray()
    }

    private fun refused(bytes: ByteArray, name: String = "x.xlsx") {
        try {
            Sheet.read(bytes, name)
            fail("expected refusal")
        } catch (e: IllegalArgumentException) {
            assertTrue(e.message!!.isNotBlank())
        }
    }

    @Test fun doctypeAndEntitiesAreRefused() {
        // XXE: an external entity must never be fetched or expanded.
        refused(workbook(sheet("""<row><c r="A1" t="inlineStr"><is><t>&xxe;</t></is></c></row>"""),
            mapOf("xl/sharedStrings.xml" to """<?xml version="1.0"?><!DOCTYPE s [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><sst/>""")))
        // Billion-laughs style internal entities in the sheet itself.
        refused(workbook("""<?xml version="1.0"?><!DOCTYPE w [<!ENTITY a "xxxxxxxxxx"><!ENTITY b "&a;&a;&a;">]><worksheet><sheetData><row><c r="A1" t="inlineStr"><is><t>&b;</t></is></c></row></sheetData></worksheet>"""))
    }

    @Test fun zipBombsAndPartFloodsAreRefused() {
        // One part expanding past the per-entry cap (highly compressible zeros).
        val big = "0".repeat(Sheet.MAX_ENTRY_BYTES + 1)
        refused(workbook(sheet("<row/>"), mapOf("xl/sharedStrings.xml" to big)))
        // Too many parts.
        val many = (1..Sheet.MAX_ZIP_ENTRIES + 1).associate { "xl/worksheets/s$it.xml" to "<x/>" }
        refused(xlsx(many))
        // A repeated part (written by hand: ZipOutputStream refuses duplicates).
        refused(duplicateEntryZip("xl/workbook.xml", "<workbook/>"))
    }

    @Test fun macrosAndOtherPartsAreNeverExpanded() {
        // vbaProject.bin and media are ignored; the sheet still reads.
        val bytes = workbook(
            sheet("""<row><c r="A1" t="inlineStr"><is><t>Folder</t></is></c><c r="B1" t="inlineStr"><is><t>3046</t></is></c></row>"""),
            mapOf("xl/vbaProject.bin" to "MZ-not-a-macro-we-run", "xl/media/image1.png" to "png"),
        )
        assertEquals("• Folder · 3046", Sheet.read(bytes, "x.xlsm").text)
    }

    @Test fun farOutColumnsAndHugeCellsAreCapped() {
        // A cell at column XFD must not pad a 16k-wide row; it is skipped.
        val bytes = workbook(sheet(
            """<row><c r="A1" t="inlineStr"><is><t>Keep</t></is></c><c r="XFD1" t="inlineStr"><is><t>Far</t></is></c></row>"""))
        assertEquals("• Keep", Sheet.read(bytes, "x.xlsx").text)

        // Oversized file refused before parsing.
        refused(ByteArray(Sheet.MAX_BYTES + 1), "x.csv")
        // Streaming cap.
        try {
            Sheet.readCapped(ByteArrayInputStream(ByteArray(2048)), max = 1024)
            fail("expected refusal")
        } catch (e: IllegalArgumentException) { /* expected */ }
        assertEquals(512, Sheet.readCapped(ByteArrayInputStream(ByteArray(512)), max = 1024).size)
    }

    @Test fun csvRowsColumnsAndCellsAreCapped() {
        val manyRows = (1..Sheet.MAX_PARSED_ROWS + 500).joinToString("\n") { "row$it" }
        assertTrue(Sheet.csv(manyRows).size <= Sheet.MAX_PARSED_ROWS)

        val wide = (1..200).joinToString(",") { "c$it" }
        assertTrue(Sheet.csv(wide)[0].size <= Sheet.MAX_COLUMNS)

        val hugeCell = "x".repeat(Sheet.MAX_CELL_CHARS + 5000)
        val cell = Sheet.csv(hugeCell)[0][0] as Sheet.Cell.Text
        assertTrue(cell.s.length <= Sheet.MAX_CELL_CHARS)
    }

    @Test fun malformedStylesDoNotCrash() {
        val bytes = workbook(
            sheet("""<row><c r="A1"><v>42</v></c></row>"""),
            mapOf("xl/styles.xml" to """<?xml version="1.0"?><styleSheet><numFmts><numFmt numFmtId="oops" formatCode="yyyy"/></numFmts><cellXfs><xf numFmtId="oops"/></cellXfs></styleSheet>"""),
        )
        assertEquals("• 42", Sheet.read(bytes, "x.xlsx").text)
    }
}
