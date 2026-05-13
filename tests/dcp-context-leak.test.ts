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

const testDataHome = join(tmpdir(), `opencode-dcp-context-leak-tests-${process.pid}`)
const testConfigHome = join(tmpdir(), `opencode-dcp-context-leak-config-tests-${process.pid}`)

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

// Theory 2: Context stays bounded across compact + compress cycles with Opencode compaction summary
test("context stays bounded across compact and compress cycles with Opencode compaction", async () => {
    const { resetOnCompaction } = await import("../lib/state/utils")

    const sessionID = `ses_theory2_${Date.now()}`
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

    const contextSizes: number[] = []

    for (let cycle = 0; cycle < 3; cycle++) {
        // Compress M02+M03 (anchor=M02, compressMessageId=M03)
        createTestBlock(state, {
            startId: "M02", endId: "M03", anchorMessageId: "M02",
            compressMessageId: "M03", summary: `Cycle ${cycle} compressed.`,
            messageIds: ["M02", "M03"], toolIds: ["call-task-1"],
        })

        syncCompressionBlocks(state, logger, messages)
        filterCompressedRanges(state, logger, config, messages)

        const tokens = countContextTokens(messages)
        const count = messages.length
        contextSizes.push(count)
        logContext(messages, `Cycle ${cycle} after compress`)

        // Simulate Opencode compaction — adds compaction summary, then DCP adopts it
        const compactSummaryId = `S_compact_${cycle}`
        messages.push({
            info: {
                id: compactSummaryId, role: "assistant", sessionID,
                summary: true, mode: "compaction", time: { created: 50 + cycle }
            } as WithParts["info"],
            parts: [{ type: "text", text: `## Goal\nCycle ${cycle}` }],
        })
        resetOnCompaction(state, messages)

        // After compaction, Opencode keeps only from S_compact onward
        const compactIdx = messages.findIndex((m) => m.info.id === compactSummaryId)
        messages.splice(0, compactIdx)

        // Add new messages (simulating LLM generating new responses)
        messages.push({
            info: { id: "M02", role: "assistant", sessionID, agent: "assistant", time: { created: 60 + cycle } } as WithParts["info"],
            parts: [textPart("M02", sessionID, "p2", "I mapped the code path")],
        })
        messages.push({
            info: { id: "M03", role: "assistant", sessionID, agent: "assistant", time: { created: 61 + cycle } } as WithParts["info"],
            parts: [textPart("M03", sessionID, "p3", "I also ran a task tool"),
                toolPart("M03", sessionID, "call-task-1", "task", "task output body")],
        })
        messages.push({
            info: { id: `M${10 + cycle}`, role: "assistant", sessionID, agent: "assistant", time: { created: 70 + cycle } } as WithParts["info"],
            parts: [textPart(`M${10 + cycle}`, sessionID, `p-${10 + cycle}`, `New response ${cycle}`)],
        })
    }

    console.log(`Context sizes across cycles: ${contextSizes.join(", ")}`)

    // Context should stay bounded — DCP adopts Opencode compaction summary
    // and only tracks post-compaction messages, preventing ghost summary accumulation
    assert.ok(
        contextSizes[2] <= contextSizes[0] + 2,
        `Context should stay bounded: cycle 2 has ${contextSizes[2]} msgs, cycle 0 has ${contextSizes[0]} msgs`,
    )
})
