import assert from "node:assert/strict"
import test from "node:test"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { mkdirSync } from "node:fs"
import { syncCompressionBlocks } from "../lib/messages/sync"
import { filterCompressedRanges } from "../lib/messages/prune"
import { createSessionState, type WithParts, type CompressionBlock } from "../lib/state"
import { findLastOpencodeCompactionSummary, resetOnCompaction, isMessageCompacted } from "../lib/state/utils"
import type { PluginConfig } from "../lib/config"
import { Logger } from "../lib/logger"

const testDataHome = join(tmpdir(), `opencode-dcp-adopt-tests-${process.pid}`)
const testConfigHome = join(tmpdir(), `opencode-dcp-adopt-config-tests-${process.pid}`)

process.env.XDG_DATA_HOME = testDataHome
process.env.XDG_CONFIG_HOME = testConfigHome

mkdirSync(testDataHome, { recursive: true })
mkdirSync(testConfigHome, { recursive: true })

function buildConfig(): PluginConfig {
    return {
        enabled: true, debug: false, pruneNotification: "off", pruneNotificationType: "chat",
        commands: { enabled: true, protectedTools: [] },
        manualMode: { enabled: false, automaticStrategies: true },
        turnProtection: { enabled: false, turns: 4 },
        experimental: { allowSubAgents: false, customPrompts: false },
        protectedFilePatterns: [],
        compress: {
            mode: "range", permission: "allow", showCompression: false,
            maxContextLimit: 150000, minContextLimit: 50000, nudgeFrequency: 5,
            iterationNudgeThreshold: 15, nudgeForce: "soft", protectedTools: ["task"],
            protectTags: false, protectUserMessages: false,
        },
        strategies: {
            deduplication: { enabled: true, protectedTools: [] },
            purgeErrors: { enabled: true, turns: 4, protectedTools: [] },
        },
    }
}

function textPart(messageID: string, sessionID: string, id: string, text: string) {
    return { id, messageID, sessionID, type: "text" as const, text }
}

function createTestBlock(
    state: SessionState,
    options: {
        startId: string
        endId: string
        anchorMessageId: string
        compressMessageId: string
        summary: string
        messageIds?: string[]
        toolIds?: string[]
    },
): CompressionBlock {
    const blockId = state.prune.messages.nextBlockId++
    const runId = state.prune.messages.nextRunId++
    const block: CompressionBlock = {
        blockId, runId, active: false, deactivatedByUser: false,
        compressedTokens: 1000, summaryTokens: 100, durationMs: 0, mode: "range",
        topic: "Test compression", startId: options.startId, endId: options.endId,
        anchorMessageId: options.anchorMessageId, compressMessageId: options.compressMessageId,
        includedBlockIds: [], consumedBlockIds: [], parentBlockIds: [],
        directMessageIds: options.messageIds || [], directToolIds: options.toolIds || [],
        effectiveMessageIds: options.messageIds || [], effectiveToolIds: options.toolIds || [],
        createdAt: Date.now(), summary: options.summary,
    }
    state.prune.messages.blocksById.set(blockId, block)
    for (const msgId of options.messageIds || []) {
        if (!state.prune.messages.byMessageId.has(msgId)) {
            state.prune.messages.byMessageId.set(msgId, { tokenCount: 500, allBlockIds: [], activeBlockIds: [] })
        }
        state.prune.messages.byMessageId.get(msgId)!.allBlockIds.push(blockId)
    }
    return block
}

// Test 1: Detection function identifies Opencode compaction summary
test("findLastOpencodeCompactionSummary detects Opencode compaction summary", () => {
    const sessionID = "ses_test_detect"
    const messages: WithParts[] = [
        {
            info: { id: "M01", role: "user", sessionID, time: { created: 1 } } as WithParts["info"],
            parts: [],
        },
        {
            info: { id: "M02", role: "assistant", sessionID, summary: true, mode: "compaction", time: { created: 2 } } as WithParts["info"],
            parts: [],
        },
        {
            info: { id: "M03", role: "assistant", sessionID, summary: true, mode: "dcp", time: { created: 3 } } as WithParts["info"],
            parts: [],
        },
    ]

    const result = findLastOpencodeCompactionSummary(messages)
    assert.equal(result?.info.id, "M02", "Should find Opencode compaction summary (mode: compaction)")
})

// Test 2: resetOnCompaction adopts Opencode compaction summary
test("resetOnCompaction adopts Opencode compaction summary", async () => {
    const { createSessionState } = await import("../lib/state")
    const state = createSessionState()
    const sessionID = "ses_test_adopt"

    // Set up DCP state
    createTestBlock(state, {
        startId: "M02", endId: "M03", anchorMessageId: "M02",
        compressMessageId: "M04", summary: "DCP compressed.",
        messageIds: ["M02", "M03"],
    })

    // Add messages including Opencode compaction summary
    const messages: WithParts[] = [
        {
            info: { id: "M01", role: "user", sessionID, time: { created: 1 } } as WithParts["info"],
            parts: [],
        },
        {
            info: { id: "M02", role: "assistant", sessionID, time: { created: 2 } } as WithParts["info"],
            parts: [],
        },
        {
            info: { id: "M03", role: "assistant", sessionID, time: { created: 3 } } as WithParts["info"],
            parts: [],
        },
        {
            info: {
                id: "S_compact", role: "assistant", sessionID,
                summary: true, mode: "compaction", time: { created: 4 }
            } as WithParts["info"],
            parts: [{ type: "text", text: "## Goal\nTest session" }],
        },
    ]

    // Before: DCP has state
    assert.ok(state.prune.messages.blocksById.size > 0, "Blocks exist before compaction")

    // Call resetOnCompaction
    resetOnCompaction(state, messages)

    // After: DCP blocks are cleared, compaction summary is adopted
    assert.equal(state.prune.messages.blocksById.size, 0, "Blocks cleared after compaction")
    assert.equal(state.prune.messages.byMessageId.size, 0, "Message mappings cleared")
    assert.equal(state.lastOpencodeCompactionId, "S_compact", "Compaction summary ID recorded")
    assert.equal(state.lastOpencodeCompactionTimestamp, 4, "Compaction timestamp recorded")
})

// Test 3: No ghost summaries after compaction
test("No ghost summaries after Opencode compaction", async () => {
    const state = createSessionState()
    const logger = new Logger(false)
    const config = buildConfig()
    const sessionID = "ses_test_ghost"

    const messages: WithParts[] = [
        {
            info: { id: "M01", role: "user", sessionID, time: { created: 1 } } as WithParts["info"],
            parts: [textPart("M01", sessionID, "p1", "Hello")],
        },
        {
            info: { id: "M02", role: "assistant", sessionID, time: { created: 2 } } as WithParts["info"],
            parts: [textPart("M02", sessionID, "p2", "World")],
        },
        {
            info: {
                id: "S_compact", role: "assistant", sessionID,
                summary: true, mode: "compaction", time: { created: 3 }
            } as WithParts["info"],
            parts: [{ type: "text", text: "## Goal\nTest" }],
        },
    ]

    // Simulate compaction
    resetOnCompaction(state, messages)

    // After compaction, Opencode's filterCompacted keeps only messages from S_compact onward
    // So we keep S_compact and discard everything before it
    const compactIdx = messages.findIndex((m) => m.info.id === "S_compact")
    messages.splice(0, compactIdx) // Remove everything before S_compact

    // User sends a follow-up (simulating conversation continuing after compaction)
    messages.push({
        info: { id: "M03", role: "user", sessionID, time: { created: 4 } } as WithParts["info"],
        parts: [textPart("M03", sessionID, "p3", "Follow up question")],
    })

    // LLM regenerates M02 (new message with same ID, appended after compaction)
    messages.push({
        info: { id: "M02", role: "assistant", sessionID, time: { created: 5 } } as WithParts["info"],
        parts: [textPart("M02", sessionID, "p2", "New response")],
    })

    // DCP compresses M02 — don't add to byMessageId since M02 should survive filterCompressedRanges
    // The summary will be injected at the anchor point (M03 user message) which precedes M02
    const blockId = state.prune.messages.nextBlockId++
    const runId = state.prune.messages.nextRunId++
    const block: CompressionBlock = {
        blockId, runId, active: false, deactivatedByUser: false,
        compressedTokens: 1000, summaryTokens: 100, durationMs: 0, mode: "range",
        topic: "Test compression", startId: "M02", endId: "M02",
        anchorMessageId: "M03", compressMessageId: "M02",
        includedBlockIds: [], consumedBlockIds: [], parentBlockIds: [],
        directMessageIds: [], directToolIds: [],
        effectiveMessageIds: [], effectiveToolIds: [],
        createdAt: Date.now(), summary: "Compressed.",
    }
    state.prune.messages.blocksById.set(blockId, block)

    syncCompressionBlocks(state, logger, messages)
    filterCompressedRanges(state, logger, config, messages)

    // Count summaries in the stream
    const allSummaries = messages.filter((m) => m.info.summary === true)
    console.log("All messages:", messages.map((m) => `${m.info.id} (${m.info.role}, summary=${m.info.summary}, mode=${(m.info as any).mode})`))
    console.log("All summaries:", allSummaries.map((m) => m.info.id))
    const dcpSummaries = messages.filter((m) => m.info.id.startsWith("msg_dcp_summary"))
    console.log("DCP summaries:", dcpSummaries.map((m) => m.info.id))
    assert.equal(dcpSummaries.length, 1, "Only one DCP summary (no ghost summaries)")
})

// Test 4: isMessageCompacted treats pre-compaction messages as compacted
test("isMessageCompacted treats pre-compaction messages as compacted", async () => {
    const state = createSessionState()
    state.lastOpencodeCompactionTimestamp = 100
    const sessionID = "ses_test_compacted"

    const msgBefore: WithParts = {
        info: { id: "M01", role: "assistant", sessionID, time: { created: 50 } } as WithParts["info"],
        parts: [],
    }

    const msgAfter: WithParts = {
        info: { id: "M02", role: "assistant", sessionID, time: { created: 150 } } as WithParts["info"],
        parts: [],
    }

    assert.ok(isMessageCompacted(state, msgBefore), "Message before compaction is compacted")
    assert.equal(isMessageCompacted(state, msgAfter), false, "Message after compaction is not compacted")
})

// Test 5: Original behavior preserved when no Opencode summary detected
test("resetOnCompaction uses original behavior when no Opencode summary detected", async () => {
    const state = createSessionState()

    // Set up DCP state
    createTestBlock(state, {
        startId: "M02", endId: "M03", anchorMessageId: "M02",
        compressMessageId: "M04", summary: "DCP compressed.",
        messageIds: ["M02", "M03"],
    })

    // Messages without Opencode compaction summary
    const messages: WithParts[] = [
        {
            info: { id: "M01", role: "user", time: { created: 1 } } as WithParts["info"],
            parts: [],
        },
        {
            info: { id: "M02", role: "assistant", time: { created: 2 } } as WithParts["info"],
            parts: [],
        },
        {
            info: { id: "M03", role: "assistant", time: { created: 3 } } as WithParts["info"],
            parts: [],
        },
    ]

    resetOnCompaction(state, messages)

    // Original behavior: everything is wiped
    assert.equal(state.prune.messages.blocksById.size, 0, "Blocks wiped")
    assert.equal(state.lastOpencodeCompactionId, null, "No compaction summary recorded")
})

// Test 5b: Fallback path resets lastOpencodeCompactionTimestamp (catches regression of FLAW 1)
test("resetOnCompaction fallback path resets lastOpencodeCompactionTimestamp", async () => {
    const state = createSessionState()
    state.lastOpencodeCompactionId = "S_old_compaction"
    state.lastOpencodeCompactionTimestamp = 999

    const messages: WithParts[] = [
        {
            info: { id: "M01", role: "user", time: { created: 1 } } as WithParts["info"],
            parts: [],
        },
    ]

    resetOnCompaction(state, messages)

    assert.equal(state.lastOpencodeCompactionId, null, "Compaction ID reset in fallback path")
    assert.equal(state.lastOpencodeCompactionTimestamp, 0, "Compaction timestamp reset in fallback path")
})

// Test 6: Full integration cycle — no context leak
test("Full compaction cycle: no context leak", async () => {
    const state = createSessionState()
    const logger = new Logger(false)
    const config = buildConfig()
    const sessionID = "ses_test_full"

    const contextSizes: number[] = []

    for (let cycle = 0; cycle < 3; cycle++) {
        // Initial messages
        const messages: WithParts[] = [
            {
                info: { id: "M01", role: "user", sessionID, time: { created: 1 } } as WithParts["info"],
                parts: [textPart("M01", sessionID, "p1", "Hello")],
            },
            {
                info: { id: "M02", role: "assistant", sessionID, time: { created: 2 } } as WithParts["info"],
                parts: [textPart("M02", sessionID, "p2", "World")],
            },
            {
                info: { id: "M03", role: "assistant", sessionID, time: { created: 3 } } as WithParts["info"],
                parts: [textPart("M03", sessionID, "p3", "Foo")],
            },
            {
                info: { id: "M04", role: "assistant", sessionID, time: { created: 4 } } as WithParts["info"],
                parts: [textPart("M04", sessionID, "p4", "Bar")],
            },
        ]

        // DCP compresses M02, M03
        createTestBlock(state, {
            startId: "M02", endId: "M03", anchorMessageId: "M02",
            compressMessageId: "M04", summary: `Cycle ${cycle} compressed.`,
            messageIds: ["M02", "M03"],
        })

        syncCompressionBlocks(state, logger, messages)
        filterCompressedRanges(state, logger, config, messages)

        contextSizes.push(messages.length)

        // Simulate Opencode compaction
        const compactSummaryId = `S_compact_${cycle}`
        messages.push({
            info: {
                id: compactSummaryId, role: "assistant", sessionID,
                summary: true, mode: "compaction", time: { created: 10 + cycle }
            } as WithParts["info"],
            parts: [{ type: "text", text: `## Goal\nCycle ${cycle}` }],
        })

        // DCP adopts the compaction summary
        resetOnCompaction(state, messages)

        // LLM regenerates M02, M03
        messages.push({
            info: { id: "M02", role: "assistant", sessionID, time: { created: 20 + cycle } } as WithParts["info"],
            parts: [textPart("M02", sessionID, "p2", `New response ${cycle}`)],
        })
    }

    // Context should stay bounded
    assert.ok(
        contextSizes[2] <= contextSizes[0] + 2,
        `Context should stay bounded: cycle 2 has ${contextSizes[2]} msgs, cycle 0 has ${contextSizes[0]} msgs`,
    )
})

// Test 7: checkSession (production entry point) adopts Opencode compaction
test("checkSession adopts Opencode compaction summary via production flow", async () => {
    const { checkSession } = await import("../lib/state/state")
    const { findLastOpencodeCompactionSummary, findLastCompactionTimestamp } = await import("../lib/state/utils")
    const state = createSessionState()
    const logger = new Logger(false)
    const sessionID = `ses_test_cs_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`

    const messages: WithParts[] = [
        {
            info: { id: "M01", role: "user", sessionID, time: { created: 1 } } as WithParts["info"],
            parts: [textPart("M01", sessionID, "p1", "Hello")],
        },
        {
            info: { id: "M02", role: "assistant", sessionID, time: { created: 2 } } as WithParts["info"],
            parts: [textPart("M02", sessionID, "p2", "World")],
        },
        {
            info: {
                id: "S_compact", role: "assistant", sessionID,
                summary: true, mode: "compaction", time: { created: 3 }
            } as WithParts["info"],
            parts: [{ type: "text", text: "## Goal\nTest" }],
        },
    ]

 

    // Set up DCP state before compaction
    createTestBlock(state, {
        startId: "M02", endId: "M02", anchorMessageId: "M01",
        compressMessageId: "M02", summary: "DCP compressed.",
        messageIds: ["M02"],
    })

    assert.ok(state.prune.messages.blocksById.size > 0, "DCP blocks exist before checkSession")
    assert.equal(state.lastOpencodeCompactionId, null, "No opencode compaction before")

    // call checkSession — this is what runs in production via the plugin hook
    await checkSession(null as any, state, logger, messages, false)

    // After checkSession: DCP should have adopted the compaction summary
    assert.equal(state.prune.messages.blocksById.size, 0, "DCP blocks cleared after checkSession")
    assert.equal(state.lastOpencodeCompactionId, "S_compact", "checkSession adopted compaction summary")
    assert.equal(state.lastOpencodeCompactionTimestamp, 3, "checkSession recorded compaction timestamp")
    assert.equal(state.lastCompaction, 3, "checkSession updated lastCompaction timestamp")
})

// Test 8: checkSession does not false-positive on DCP user-role summaries
test("checkSession does not false-positive on DCP user-role summaries", async () => {
    const { checkSession } = await import("../lib/state/state")
    const state = createSessionState()
    const logger = new Logger(false)
    const sessionID = `ses_test_bw_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`

    // Pre-set session ID so ensureSessionInitialized skips resetSessionState
    state.sessionId = sessionID

    // No assistant summary messages exist - DCP synthetic summaries are user-role
    // This should NOT trigger checkSession's compaction detection
    const messages: WithParts[] = [
        {
            info: { id: "M01", role: "user", sessionID, time: { created: 1 } } as WithParts["info"],
            parts: [textPart("M01", sessionID, "p1", "Hello")],
        },
        {
            info: { id: "M02", role: "assistant", sessionID, time: { created: 2 } } as WithParts["info"],
            parts: [textPart("M02", sessionID, "p2", "World")],
        },
    ]

    const initialBlockId = state.prune.messages.nextBlockId++
    const initialRunId = state.prune.messages.nextRunId++
    const block: CompressionBlock = {
        blockId: initialBlockId, runId: initialRunId, active: true, deactivatedByUser: false,
        compressedTokens: 1000, summaryTokens: 100, durationMs: 0, mode: "range",
        topic: "Test", startId: "M02", endId: "M02", anchorMessageId: "M01",
        compressMessageId: "M02", includedBlockIds: [], consumedBlockIds: [], parentBlockIds: [],
        directMessageIds: ["M02"], directToolIds: [],
        effectiveMessageIds: ["M02"], effectiveToolIds: [],
        createdAt: Date.now(), summary: "DCP compressed.",
    }
    state.prune.messages.blocksById.set(initialBlockId, block)
    state.prune.messages.activeBlockIds.add(initialBlockId)
    state.prune.messages.activeByAnchorMessageId.set("M01", initialBlockId)

    await checkSession(null as any, state, logger, messages, false)

    // No assistant summary messages exist, so findLastCompactionTimestamp returns 0
    // DCP blocks should remain intact
    assert.ok(state.prune.messages.blocksById.size > 0, "DCP blocks preserved (no false-positive compaction)")
})

// Test 9: checkSession handles multiple compactions with increasing timestamps
test("checkSession handles sequential compactions correctly", async () => {
    const { checkSession } = await import("../lib/state/state")
    const state = createSessionState()
    const logger = new Logger(false)
    const sessionID = `ses_test_multi_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`

    // First compaction
    const messages1: WithParts[] = [
        {
            info: { id: "M01", role: "user", sessionID, time: { created: 1 } } as WithParts["info"],
            parts: [textPart("M01", sessionID, "p1", "Hello")],
        },
        {
            info: { id: "S1", role: "assistant", sessionID, summary: true, mode: "compaction", time: { created: 100 } } as WithParts["info"],
            parts: [{ type: "text", text: "## Goal\nFirst" }],
        },
    ]

     await checkSession(null as any, state, logger, messages1, false)
    assert.equal(state.lastOpencodeCompactionId, "S1", "First compaction adopted")
    assert.equal(state.lastOpencodeCompactionTimestamp, 100, "First timestamp recorded")

    // Second compaction with newer timestamp
    const messages2: WithParts[] = [
        {
            info: { id: "M01", role: "user", sessionID, time: { created: 1 } } as WithParts["info"],
            parts: [textPart("M01", sessionID, "p1", "Hello")],
        },
        {
            info: { id: "S1", role: "assistant", sessionID, summary: true, mode: "compaction", time: { created: 100 } } as WithParts["info"],
            parts: [{ type: "text", text: "## Goal\nFirst" }],
        },
        {
            info: { id: "M02", role: "assistant", sessionID, time: { created: 200 } } as WithParts["info"],
            parts: [textPart("M02", sessionID, "p2", "New")],
        },
        {
            info: { id: "S2", role: "assistant", sessionID, summary: true, mode: "compaction", time: { created: 300 } } as WithParts["info"],
            parts: [{ type: "text", text: "## Goal\nSecond" }],
        },
    ]

    await checkSession(null as any, state, logger, messages2, false)
    assert.equal(state.lastOpencodeCompactionId, "S2", "Second compaction adopted")
    assert.equal(state.lastOpencodeCompactionTimestamp, 300, "Second timestamp recorded")
    assert.equal(state.lastCompaction, 300, "lastCompaction updated to second timestamp")
})

// Test 10: checkSession does not re-trigger on same compaction (deduplication)
test("checkSession deduplicates same compaction timestamp", async () => {
    const { checkSession } = await import("../lib/state/state")
    const state = createSessionState()
    const logger = new Logger(false)
    const sessionID = "ses_test_dedup"

    const messages: WithParts[] = [
        {
            info: { id: "M01", role: "user", sessionID, time: { created: 1 } } as WithParts["info"],
            parts: [textPart("M01", sessionID, "p1", "Hello")],
        },
        {
            info: { id: "S1", role: "assistant", sessionID, summary: true, mode: "compaction", time: { created: 100 } } as WithParts["info"],
            parts: [{ type: "text", text: "## Goal\nTest" }],
        },
    ]

    // First call
    await checkSession(null as any, state, logger, messages, false)
    const firstCompactionId = state.lastOpencodeCompactionId
    const firstTimestamp = state.lastOpencodeCompactionTimestamp

    // Second call with same messages (simulates checkSession being called again)
    await checkSession(null as any, state, logger, messages, false)

    // Should not change — deduplication via lastCompaction timestamp
    assert.equal(state.lastOpencodeCompactionId, firstCompactionId, "Compaction ID unchanged after re-call")
    assert.equal(state.lastOpencodeCompactionTimestamp, firstTimestamp, "Timestamp unchanged after re-call")
})
