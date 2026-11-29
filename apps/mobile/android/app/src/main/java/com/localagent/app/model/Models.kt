package com.localagent.app.model

data class Persona(
    val id: String,
    val name: String,
    val title: String = "",
    val description: String = "",
    val emoji: String = "",
    val accent: String = "#E4B56A",
    val pinned: Boolean = false,
    val hidden: Boolean = false,
    val unread: Int = 0,
    val voiceReply: Boolean = false,
    val voiceName: String = "",
    val language: String = "auto",
    val avatarKind: String = "initials",
    val avatarRef: String = "",
)

data class ChatSession(
    val id: String,
    val agentId: String?,
    val title: String,
    val modelPin: String? = null,
    val effort: String? = null,
    val mode: String = "chat",
    val updatedAt: String = "",
    val summary: String = "",
)

data class ToolCall(
    val id: String? = null,
    val name: String,
    val arguments: String? = null,
)

data class ChatMessage(
    val id: String,
    val role: String,
    val content: String,
    val agentId: String? = null,
    val thinking: String? = null,
    val routingNote: String? = null,
    val toolName: String? = null,
    val toolCallId: String? = null,
    val runId: String? = null,
    val toolCalls: List<ToolCall> = emptyList(),
    val createdAt: String = "",
)

data class UsableModel(
    val id: String,
    val name: String,
    val local: Boolean,
    val disabled: Boolean = false,
    val reason: String? = null,
)

data class ContextBreakdown(
    val budget: Int,
    val used: Int,
    val remaining: Int,
    val outputReserve: Int,
    val systemPrompt: Int,
    val personaAndTools: Int,
    val memory: Int,
    val history: Int,
    val files: Int,
) {
    val percent: Int get() = if (budget > 0) ((used * 100L) / budget).toInt().coerceIn(0, 100) else 0
}

data class ApprovalItem(
    val id: String,
    val runId: String,
    val toolName: String,
    val reason: String,
    /** safe | low | medium | high. Anything the server did not label counts as high. */
    val risk: String = "high",
    /** The command, path or action that will run, secrets redacted by the server. */
    val summary: String = "",
    val sessionId: String? = null,
    val sessionTitle: String? = null,
    val agentName: String? = null,
    val createdAt: String = "",
    val toolCallId: String = "",
)

data class PrefillSnapshot(
    val total: Int = 0,
    val cached: Int = 0,
    val processed: Int = 0,
    val toEval: Int = 0,
    val evaluated: Int = 0,
    val prefillPct: Int = 0,
    val promptPct: Int = 0,
    val cacheHitPct: Int = 0,
    val timeMs: Long = 0L,
    val tokPerSec: Double? = null,
    val etaSec: Double? = null,
    val done: Boolean = false,
) {
    fun formatEta(): String? {
        val sec = etaSec ?: return null
        if (!sec.isFinite() || sec <= 0.0) return null
        val rounded = kotlin.math.round(sec).toInt().coerceAtLeast(1)
        return if (rounded < 60) "~${rounded}s"
        else {
            val m = rounded / 60
            val s = rounded % 60
            if (s > 0) "~${m}m ${s}s" else "~${m}m"
        }
    }

    fun formatStatus(): String {
        val eta = formatEta()
        val cachedPrefix = if (cached >= 1000) "Cached ${cached / 1000}k · " else ""
        return if (eta != null) "${cachedPrefix}Prefill ${prefillPct}% · $eta" else "${cachedPrefix}Prefill ${prefillPct}%"
    }
}

data class LiveStreamSnapshot(
    val text: String = "",
    val thinking: String = "",
    val status: String = "",
    val detail: String = "",
    val waitInfo: org.json.JSONObject? = null,
    val focus: String = "",
    val phase: String = "",
    val startedAt: String? = null,
    val prefill: PrefillSnapshot? = null,
)

data class PlanItem(
    val id: String,
    val text: String,
    val status: String = "pending",
    val note: String? = null,
)

data class SessionPlan(
    val id: String,
    val items: List<PlanItem> = emptyList(),
    val canUndo: Boolean = false,
    val createdAt: String? = null,
    val updatedAt: String? = null,
)

data class EditDiff(
    val id: String,
    val label: String,
    val diff: String,
    val revertedAt: String? = null,
    val runId: String? = null,
    val keptAt: String? = null,
    val keptFiles: List<String> = emptyList(),
    val revertedFiles: List<String> = emptyList(),
)

data class EditFileEntry(
    val edit: EditDiff,
    val label: String,
    val diffLines: List<String>,
    val added: Int,
    val removed: Int,
    val kept: Boolean,
    val reverted: Boolean,
)

data class EditGroup(
    val key: String,
    val runId: String?,
    val edits: List<EditDiff>,
    val files: List<EditFileEntry>,
    val fileCount: Int,
    val added: Int,
    val removed: Int,
    val allKept: Boolean,
    val allReverted: Boolean,
)

fun groupEdits(edits: List<EditDiff>, localKeptIds: Set<String> = emptySet()): List<EditGroup> {
    if (edits.isEmpty()) return emptyList()
    val grouped = LinkedHashMap<String, MutableList<EditDiff>>()
    for (edit in edits) {
        val key = edit.runId?.takeIf { it.isNotBlank() } ?: "single:${edit.id}"
        grouped.getOrPut(key) { mutableListOf() }.add(edit)
    }
    return grouped.entries.map { (key, list) ->
        val runId = list.firstOrNull()?.runId?.takeIf { it.isNotBlank() }
        val fileEntries = mutableListOf<EditFileEntry>()
        val uniqueLabels = LinkedHashSet<String>()
        var totalAdded = 0
        var totalRemoved = 0
        for (edit in list) {
            val labels = edit.label.split(',').map { it.trim() }.filter { it.isNotEmpty() }.ifEmpty { listOf(edit.label) }
            val lines = edit.diff.lines()
            val editAdded = lines.count { it.startsWith("+") && !it.startsWith("+++") }
            val editRemoved = lines.count { it.startsWith("-") && !it.startsWith("---") }
            totalAdded += editAdded
            totalRemoved += editRemoved
            val isLocallyKept = edit.id in localKeptIds
            for (lbl in labels) {
                uniqueLabels.add(lbl)
                val fileKept = isLocallyKept || !edit.keptAt.isNullOrBlank() || edit.keptFiles.any { it.endsWith(lbl) || lbl.endsWith(it) }
                val fileReverted = !edit.revertedAt.isNullOrBlank() || edit.revertedFiles.any { it.endsWith(lbl) || lbl.endsWith(it) }
                fileEntries.add(
                    EditFileEntry(
                        edit = edit,
                        label = lbl,
                        diffLines = lines,
                        added = editAdded,
                        removed = editRemoved,
                        kept = fileKept,
                        reverted = fileReverted,
                    ),
                )
            }
        }
        EditGroup(
            key = key,
            runId = runId,
            edits = list,
            files = fileEntries,
            fileCount = uniqueLabels.size.coerceAtLeast(1),
            added = totalAdded,
            removed = totalRemoved,
            allKept = list.all { it.id in localKeptIds || !it.keptAt.isNullOrBlank() },
            allReverted = list.all { !it.revertedAt.isNullOrBlank() },
        )
    }
}

data class RunStep(
    val id: String,
    val kind: String,
    val name: String,
    val status: String,
    val latencyMs: Int = 0,
    val output: String = "",
    val error: String? = null,
)

data class SessionDetail(
    val session: ChatSession,
    val messages: List<ChatMessage>,
    val edits: List<EditDiff> = emptyList(),
    val plan: SessionPlan? = null,
    val activeRunId: String? = null,
    val activeRunStatus: String? = null,
    val live: LiveStreamSnapshot? = null,
    val breakdown: ContextBreakdown? = null,
)

data class AuthMe(
    val authenticated: Boolean,
    val username: String = "",
    val displayName: String = "",
    val role: String = "owner",
    val needsSetup: Boolean = false,
)

data class ServerSettings(
    val searxngUrl: String = "",
    val geminiTier: String = "free",
)

data class RemoteFile(
    val id: String,
    val name: String,
    val mime: String,
    val size: Long = 0,
)
