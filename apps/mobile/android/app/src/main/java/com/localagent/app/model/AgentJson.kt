package com.localagent.app.model

import org.json.JSONArray
import org.json.JSONObject

/** Parse agent and session payloads from the server so unit tests can cover the fields the faces need. */
object AgentJson {
    private fun optStr(obj: JSONObject, key: String): String? =
        obj.optString(key, "").takeIf { it.isNotBlank() && it != "null" }

    private fun stringList(arr: JSONArray?): List<String> {
        arr ?: return emptyList()
        return buildList(arr.length()) {
            for (i in 0 until arr.length()) {
                val s = arr.optString(i, "").trim()
                if (s.isNotEmpty() && s != "null") add(s)
            }
        }
    }

    fun prefill(obj: JSONObject?): PrefillSnapshot? {
        obj ?: return null
        val done = obj.optBoolean("done", false)
        if (done) return null
        val recentTps = if (!obj.isNull("recentTokPerSec")) obj.optDouble("recentTokPerSec") else Double.NaN
        val baseTps = if (!obj.isNull("prefillTokPerSec")) obj.optDouble("prefillTokPerSec") else Double.NaN
        val tokPerSec = when {
            recentTps.isFinite() && recentTps > 0.0 -> recentTps
            baseTps.isFinite() && baseTps > 0.0 -> baseTps
            else -> null
        }
        val rawEta = if (!obj.isNull("etaSec")) obj.optDouble("etaSec") else Double.NaN
        val etaSec = if (rawEta.isFinite() && rawEta > 0.0) rawEta else null
        return PrefillSnapshot(
            total = obj.optInt("total", 0),
            cached = obj.optInt("cached", 0),
            processed = obj.optInt("processed", 0),
            toEval = obj.optInt("toEval", 0),
            evaluated = obj.optInt("evaluated", 0),
            prefillPct = obj.optInt("prefillPct", 0).coerceIn(0, 100),
            promptPct = obj.optInt("promptPct", 0).coerceIn(0, 100),
            cacheHitPct = obj.optInt("cacheHitPct", 0).coerceIn(0, 100),
            timeMs = obj.optLong("timeMs", 0L),
            tokPerSec = tokPerSec,
            etaSec = etaSec,
            done = false,
        )
    }

    fun editDiff(obj: JSONObject) = EditDiff(
        id = obj.optString("id", ""),
        label = obj.optString("label", "edit"),
        diff = obj.optString("diff", ""),
        revertedAt = optStr(obj, "revertedAt"),
        runId = optStr(obj, "runId"),
        keptAt = optStr(obj, "keptAt"),
        keptFiles = stringList(obj.optJSONArray("keptFiles")),
        revertedFiles = stringList(obj.optJSONArray("revertedFiles")),
    )

    fun persona(obj: JSONObject) = Persona(
        id = obj.getString("id"),
        name = obj.optString("name", "Assistant"),
        title = obj.optString("title", ""),
        description = obj.optString("description", ""),
        emoji = obj.optString("emoji", ""),
        accent = obj.optString("accent", "#E4B56A"),
        pinned = obj.optBoolean("pinned", false),
        hidden = obj.optBoolean("hidden", false),
        unread = obj.optInt("unread", 0),
        voiceReply = obj.optBoolean("voiceReply", false),
        voiceName = obj.optString("voiceName", ""),
        language = obj.optString("language", "auto"),
        avatarKind = obj.optString("avatarKind", "initials"),
        avatarRef = obj.optString("avatarRef", ""),
    )

    fun session(obj: JSONObject) = ChatSession(
        id = obj.getString("id"),
        agentId = obj.optString("agentId", "").takeIf { it.isNotBlank() && it != "null" },
        title = obj.optString("title", "").takeIf { it.isNotBlank() && it != "null" } ?: "New chat",
        modelPin = obj.optString("modelPin", "").takeIf { it.isNotBlank() && it != "null" },
        effort = obj.optString("effort", "").takeIf { it.isNotBlank() && it != "null" },
        mode = obj.optString("mode", "chat"),
        updatedAt = obj.optString("updatedAt", ""),
        summary = obj.optString("summary", "").takeIf { it != "null" }.orEmpty(),
    )
}
