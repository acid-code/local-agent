package com.localagent.app.model

import com.localagent.app.ui.SessionTime
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test
import java.time.ZoneOffset

class AgentJsonTest {
    @Test
    fun parsesFaceFieldsFromTheAgentsApi() {
        val persona = AgentJson.persona(
            JSONObject(
                """{"id":"ag_coder","name":"Coder","title":"Writes and fixes code","accent":"#9ec0e0",
                    "avatarKind":"initials","avatarRef":"blob-5","emoji":"","pinned":true}""",
            ),
        )
        assertEquals("ag_coder", persona.id)
        assertEquals("Coder", persona.name)
        assertEquals("#9ec0e0", persona.accent)
        assertEquals("initials", persona.avatarKind)
        assertEquals("blob-5", persona.avatarRef)
        assertEquals(true, persona.pinned)
    }

    @Test
    fun parsesSessionSummaryAndUpdatedAt() {
        val session = AgentJson.session(
            JSONObject(
                """{"id":"ses_1","agentId":"ag_coder","title":"make me a script","mode":"chat",
                    "updatedAt":"2026-11-22T16:00:00Z","summary":"Added a package.json script"}""",
            ),
        )
        assertEquals("ses_1", session.id)
        assertEquals("ag_coder", session.agentId)
        assertEquals("Added a package.json script", session.summary)
        assertEquals("2026-11-22T16:00:00Z", session.updatedAt)
        assertNull(session.modelPin)
    }

    @Test
    fun relativeTimeMatchesTheWebChatList() {
        val now = 1_000_000_000_000L
        fun iso(deltaMs: Long) = java.time.Instant.ofEpochMilli(now - deltaMs).toString()
        assertEquals("now", SessionTime.relative(iso(20_000), nowMs = now))
        assertEquals("5m", SessionTime.relative(iso(5 * 60_000L), nowMs = now))
        assertEquals("2h", SessionTime.relative(iso(2 * 60 * 60_000L), nowMs = now))
        assertEquals("3d", SessionTime.relative(iso(3 * 24 * 60 * 60_000L), nowMs = now))
        val late = java.time.Instant.parse("2026-11-22T16:00:00Z").toEpochMilli()
        assertEquals("Oct 4", SessionTime.relative("2026-10-04T12:00:00Z", nowMs = late, zone = ZoneOffset.UTC))
        assertEquals("", SessionTime.relative(""))
    }

    @Test
    fun parsesPrefillSnapshotAndFormatsEta() {
        val snap = AgentJson.prefill(
            JSONObject(
                """{"total":10000,"cached":4000,"processed":7120,"toEval":6000,"evaluated":3120,
                    "prefillPct":52,"promptPct":71,"cacheHitPct":40,"timeMs":15000,
                    "prefillTokPerSec":180,"recentTokPerSec":195,"etaSec":30,"done":false}""",
            ),
        )!!
        assertEquals(52, snap.prefillPct)
        assertEquals(195.0, snap.tokPerSec!!, 0.01)
        assertEquals("~30s", snap.formatEta())
        assertEquals("Cached 4k · Prefill 52% · ~30s", snap.formatStatus())

        val mins = AgentJson.prefill(JSONObject("""{"prefillPct":80,"etaSec":75,"done":false}"""))!!
        assertEquals("Prefill 80% · ~1m 15s", mins.formatStatus())

        assertNull(AgentJson.prefill(JSONObject("""{"prefillPct":100,"done":true}""")))
        assertNull(AgentJson.prefill(null))
    }

    @Test
    fun groupsEditsByRunWithAggregatedFileAndLineCounts() {
        val e1 = AgentJson.editDiff(
            JSONObject(
                """{"id":"ed1","runId":"run_1","label":"src/a.ts","diff":"@@ -1,1 +1,2 @@\n+line1\n+line2\n-old1"}""",
            ),
        )
        val e2 = AgentJson.editDiff(
            JSONObject(
                """{"id":"ed2","runId":"run_1","label":"src/b.ts, src/c.ts","diff":"@@ -1 +1 @@\n+added\n-del","keptFiles":["src/b.ts"]}""",
            ),
        )
        val e3 = AgentJson.editDiff(
            JSONObject(
                """{"id":"ed3","label":"README.md","diff":"+hi","keptAt":"2026-11-29T00:00:00Z"}""",
            ),
        )
        val groups = groupEdits(listOf(e1, e2, e3))
        assertEquals(2, groups.size)
        val g1 = groups[0]
        assertEquals("run_1", g1.key)
        assertEquals(3, g1.fileCount)
        assertEquals(3, g1.added)
        assertEquals(2, g1.removed)
        assertEquals(false, g1.allKept)
        assertEquals(true, g1.files.first { it.label == "src/b.ts" }.kept)

        val g2 = groups[1]
        assertEquals("single:ed3", g2.key)
        assertEquals(1, g2.fileCount)
        assertEquals(true, g2.allKept)
    }
}
