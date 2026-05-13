import assert from "node:assert/strict"
import test from "node:test"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { mkdirSync } from "node:fs"
import { syncCompressionBlocks } from "../lib/messages/sync"
import { filterCompressedRanges } from "../lib/messages/prune"
import { createSessionState, type WithParts, type CompressionBlock } from "../lib/state"
import type { PluginConfig } from "../lib/config"
import { Logger } from "../lib/logger"

const testDataHome = join(tmpdir(), `opencode-dcp-symptom-tests-${process.pid}`)
const testConfigHome = join(tmpdir(), `opencode-dcp-symptom-config-tests-${process.pid}`)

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

function toolPart(messageID: string, sessionID: string, callID: string, toolName: string, output: string) {
    return {
        id: `${callID}-part`, messageID, sessionID, type: "tool" as const, tool: toolName, callID,
        state: { status: "completed" as const, input: { description: "demo" }, output },
    }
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

function countContextTokens(messages: WithParts[]): number {
    let total = 0
    for (const msg of messages) {
        for (const part of msg.parts) {
            if (part.type === "text") total += part.text.length
            else if (part.type === "tool") total += (part.state.output || "").length
        }
    }
    return total
}

function logContext(messages: WithParts[], label: string): void {
    const ids = messages.map((m) => m.info.id).join(", ")
    const tokens = countContextTokens(messages)
    console.log(`${label}: Context(${messages.length} msgs, ${tokens} tokens): ${ids}`)
}

// Symptom A: Block deactivation when compressMessageId is missing
// When opencode compaction removes the assistant message containing the compress tool call,
// the entire compression block is deactivated and compressed messages leak back into context.
test("Symptom A: messages leak when compressMessageId is removed by compaction", async () => {
    const { resetOnCompaction } = await import("../lib/state/utils")

    const sessionID = `ses_symptom_a_${Date.now()}`
    const state = createSessionState()
    const logger = new Logger(false)
    const config = buildConfig()

    // Initial stream: M01-M04
    const messages: WithParts[] = [
        {
            info: { id: "M01", role: "user", sessionID, agent: "assistant",
                model: { providerID: "anthropic", modelID: "claude-test" }, time: { created: 1 } } as WithParts["info"],
            parts: [textPart("M01", sessionID, "p1", "Investigate the issue")],
        },
        {
            info: { id: "M02", role: "assistant", sessionID, agent: "assistant", time: { created: 2 } } as WithParts["info"],
            parts: [textPart("M02", sessionID, "p2", "I mapped the code path")],
        },
        {
            info: { id: "M03", role: "assistant", sessionID, agent: "assistant", time: { created: 3 } } as WithParts["info"],
            parts: [textPart("M03", sessionID, "p3", "I also ran a task tool"),
                toolPart("M03", sessionID, "call-task-1", "task", "task output body")],
        },
        {
            info: { id: "M04", role: "assistant", sessionID, agent: "assistant", time: { created: 4 } } as WithParts["info"],
            parts: [textPart("M04", sessionID, "p4", "Final conclusion")],
        },
    ]

    // Cycle 0: Compress M02+M03 (anchor=M02, compressMessageId=M04)
    createTestBlock(state, {
        startId: "M02", endId: "M03", anchorMessageId: "M02",
        compressMessageId: "M04", summary: "Cycle 0 compressed.",
        messageIds: ["M02", "M03"], toolIds: ["call-task-1"],
    })

    syncCompressionBlocks(state, logger, messages)
    filterCompressedRanges(state, logger, config, messages)

    logContext(messages, "Cycle 0 after compress")
    assert.equal(messages.length, 3, "Cycle 0: M02, M03 should be pruned, S01 injected")

    // Simulate compaction that removes M04 (the compress tool call message)
    // This is what opencode's native compaction does — it removes old assistant messages
    resetOnCompaction(state, messages)
    const m04Index = messages.findIndex((m) => m.info.id === "M04")
    if (m04Index !== -1) {
        messages.splice(m04Index, 1) // Remove M04 from the stream
    }

    // LLM regenerates M02, M03 (they reappear in the stream)
    messages.push({
        info: { id: "M02", role: "assistant", sessionID, agent: "assistant", time: { created: 2 } } as WithParts["info"],
        parts: [textPart("M02", sessionID, "p2", "I mapped the code path")],
    })
    messages.push({
        info: { id: "M03", role: "assistant", sessionID, agent: "assistant", time: { created: 3 } } as WithParts["info"],
        parts: [textPart("M03", sessionID, "p3", "I also ran a task tool"),
            toolPart("M03", sessionID, "call-task-1", "task", "task output body")],
    })

    logContext(messages, "Before cycle 1 compress (M04 removed)")

    // Cycle 1: Create new block with compressMessageId=M04 (which is NOT in stream)
    createTestBlock(state, {
        startId: "M02", endId: "M03", anchorMessageId: "M02",
        compressMessageId: "M04", summary: "Cycle 1 compressed.",
        messageIds: ["M02", "M03"], toolIds: ["call-task-1"],
    })

    syncCompressionBlocks(state, logger, messages)

    // Verify: block should be DEACTIVATED because M04 is missing
    const block = state.prune.messages.blocksById.get(1)
    assert.equal(block?.active, false, "Block should be deactivated when compressMessageId is missing")

    filterCompressedRanges(state, logger, config, messages)

    logContext(messages, "Cycle 1 after compress (M04 missing)")

    // BUG: M02 and M03 are NOT pruned because the block was deactivated
    // They leak back into context fully unpruned
    const hasM02 = messages.some((m) => m.info.id === "M02")
    const hasM03 = messages.some((m) => m.info.id === "M03")
    assert.equal(hasM02, true, "BUG: M02 leaked back into context (should be pruned)")
    assert.equal(hasM03, true, "BUG: M03 leaked back into context (should be pruned)")

    // The context grew because M02, M03 are no longer pruned
    assert.ok(
        messages.length > 3,
        `Context grew from 3 to ${messages.length} — M02, M03 leaked back`,
    )
})

// Symptom C: Total state loss on opencode compaction
// When opencode runs native compaction, ALL DCP state is wiped.
// After compaction, nothing stays pruned until the next compress tool call.
test("Symptom C: all compression state lost on compaction", async () => {
    const { resetOnCompaction } = await import("../lib/state/utils")

    const sessionID = `ses_symptom_c_${Date.now()}`
    const state = createSessionState()
    const logger = new Logger(false)
    const config = buildConfig()

    const messages: WithParts[] = [
        {
            info: { id: "M01", role: "user", sessionID, agent: "assistant",
                model: { providerID: "anthropic", modelID: "claude-test" }, time: { created: 1 } } as WithParts["info"],
            parts: [textPart("M01", sessionID, "p1", "Investigate the issue")],
        },
        {
            info: { id: "M02", role: "assistant", sessionID, agent: "assistant", time: { created: 2 } } as WithParts["info"],
            parts: [textPart("M02", sessionID, "p2", "I mapped the code path")],
        },
        {
            info: { id: "M03", role: "assistant", sessionID, agent: "assistant", time: { created: 3 } } as WithParts["info"],
            parts: [textPart("M03", sessionID, "p3", "I also ran a task tool"),
                toolPart("M03", sessionID, "call-task-1", "task", "task output body")],
        },
        {
            info: { id: "M04", role: "assistant", sessionID, agent: "assistant", time: { created: 4 } } as WithParts["info"],
            parts: [textPart("M04", sessionID, "p4", "Final conclusion")],
        },
    ]

    // Compress M02+M03
    createTestBlock(state, {
        startId: "M02", endId: "M03", anchorMessageId: "M02",
        compressMessageId: "M04", summary: "Compressed.",
        messageIds: ["M02", "M03"], toolIds: ["call-task-1"],
    })

    syncCompressionBlocks(state, logger, messages)
    filterCompressedRanges(state, logger, config, messages)

    logContext(messages, "After compress")
    assert.equal(messages.length, 3, "M02, M03 pruned")

    // Before compaction: DCP state is intact
    assert.ok(state.prune.messages.blocksById.size > 0, "Blocks exist before compaction")
    assert.ok(state.prune.messages.activeBlockIds.size > 0, "Active blocks exist before compaction")
    assert.ok(state.prune.messages.byMessageId.size > 0, "Message mappings exist before compaction")

    // Simulate compaction
    resetOnCompaction(state, messages)

    // After compaction: ALL DCP state is gone
    assert.equal(state.prune.messages.blocksById.size, 0, "BUG: All blocks wiped by compaction")
    assert.equal(state.prune.messages.activeBlockIds.size, 0, "BUG: All active blocks wiped")
    assert.equal(state.prune.messages.byMessageId.size, 0, "BUG: All message mappings wiped")
    assert.equal(state.prune.messages.activeByAnchorMessageId.size, 0, "BUG: All anchor mappings wiped")

    // M02, M03 reappear (LLM regenerates them)
    messages.push({
        info: { id: "M02", role: "assistant", sessionID, agent: "assistant", time: { created: 2 } } as WithParts["info"],
        parts: [textPart("M02", sessionID, "p2", "I mapped the code path")],
    })
    messages.push({
        info: { id: "M03", role: "assistant", sessionID, agent: "assistant", time: { created: 3 } } as WithParts["info"],
        parts: [textPart("M03", sessionID, "p3", "I also ran a task tool"),
            toolPart("M03", sessionID, "call-task-1", "task", "task output body")],
    })

    // Without a new compress tool call, M02, M03 are NOT pruned
    // DCP has zero compression state — it doesn't know M02, M03 were ever compressed
    syncCompressionBlocks(state, logger, messages)
    filterCompressedRanges(state, logger, config, messages)

    logContext(messages, "After compaction + regeneration (no new compress)")

    const hasM02 = messages.some((m) => m.info.id === "M02")
    const hasM03 = messages.some((m) => m.info.id === "M03")
    assert.equal(hasM02, true, "BUG: M02 is in context — DCP has no state to prune it")
    assert.equal(hasM03, true, "BUG: M03 is in context — DCP has no state to prune it")

    assert.ok(
        messages.length > 3,
        `Context grew from 3 to ${messages.length} — all compression state was lost`,
    )
})

// Symptom B: No summary injection when anchorMessageId is pruned by another block
// If two overlapping compression blocks exist and one block's anchor is inside
// another block's compressed range, the inner block's summary is never injected.
test("Symptom B: no summary injection when anchor is pruned by another block", async () => {
    const sessionID = `ses_symptom_b_${Date.now()}`
    const state = createSessionState()
    const logger = new Logger(false)
    const config = buildConfig()

    // Stream: M01-M05
    const messages: WithParts[] = [
        {
            info: { id: "M01", role: "user", sessionID, agent: "assistant",
                model: { providerID: "anthropic", modelID: "claude-test" }, time: { created: 1 } } as WithParts["info"],
            parts: [textPart("M01", sessionID, "p1", "Investigate the issue")],
        },
        {
            info: { id: "M02", role: "assistant", sessionID, agent: "assistant", time: { created: 2 } } as WithParts["info"],
            parts: [textPart("M02", sessionID, "p2", "I mapped the code path")],
        },
        {
            info: { id: "M03", role: "assistant", sessionID, agent: "assistant", time: { created: 3 } } as WithParts["info"],
            parts: [textPart("M03", sessionID, "p3", "I also ran a task tool"),
                toolPart("M03", sessionID, "call-task-1", "task", "task output body")],
        },
        {
            info: { id: "M04", role: "assistant", sessionID, agent: "assistant", time: { created: 4 } } as WithParts["info"],
            parts: [textPart("M04", sessionID, "p4", "Additional analysis")],
        },
        {
            info: { id: "M05", role: "assistant", sessionID, agent: "assistant", time: { created: 5 } } as WithParts["info"],
            parts: [textPart("M05", sessionID, "p5", "Final conclusion")],
        },
    ]

    // Block 1: Compress M02+M03 (anchor=M02, compressMessageId=M03)
    // Block 2: Compress M03+M04 (anchor=M03, compressMessageId=M04)
    // Block 2's anchor (M03) is inside Block 1's compressed range
    createTestBlock(state, {
        startId: "M02", endId: "M03", anchorMessageId: "M02",
        compressMessageId: "M03", summary: "Block 1 compressed.",
        messageIds: ["M02", "M03"], toolIds: ["call-task-1"],
    })

    createTestBlock(state, {
        startId: "M03", endId: "M04", anchorMessageId: "M03",
        compressMessageId: "M04", summary: "Block 2 compressed.",
        messageIds: ["M03", "M04"], toolIds: [],
    })

    syncCompressionBlocks(state, logger, messages)
    filterCompressedRanges(state, logger, config, messages)

    logContext(messages, "After overlapping compress")

    // Block 1's anchor (M02) is in the stream → S1 injected
    // Block 2's anchor (M03) is pruned by Block 1 → S2 NOT injected
    // M03 is pruned by both blocks but has no summary explaining its absence
    const hasSummaryForM03 = messages.some((m) => m.info.id.startsWith("msg_dcp_summary"))
    const m03Count = messages.filter((m) => m.info.id === "M03").length

    // M03 should be pruned (it's in both blocks' messageIds)
    assert.equal(m03Count, 0, "M03 should be pruned by overlapping blocks")

    // But Block 2's summary should NOT be injected because M03 (its anchor) was pruned
    // This creates a context hole — M03 disappeared without explanation
    // The only summary injected is for Block 1 (at M02's anchor)
    assert.ok(
        hasSummaryForM03,
        "At least one summary should be injected (Block 1's at M02)",
    )

    // The bug: Block 2's compression of M04 has no summary because its anchor (M03) was pruned
    // M04 is pruned but the user sees no explanation for why it disappeared
})
