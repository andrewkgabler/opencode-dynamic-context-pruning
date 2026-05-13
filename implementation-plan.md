# Implementation Plan: Adopt Opencode Compaction Summary

## Overview

Replace the fragile `resetOnCompaction` behavior with a simple detection-and-adopt mechanism. When DCP detects an Opencode compaction summary (`summary: true`, `mode: "compaction"`), it adopts that summary as the authoritative boundary and clears its own compression blocks. This eliminates ghost summaries, missing `compressMessageId` issues, anchor fallback problems, and total state loss.

---

## Changes Required

### 1. State Type Changes

**File:** `lib/state/types.ts`

Add a field to track the last Opencode compaction summary:

```typescript
export interface SessionState {
    // ... existing fields ...
    lastOpencodeCompactionId: string | null  // ID of last Opencode compaction summary
    lastOpencodeCompactionTimestamp: number  // Timestamp of last Opencode compaction
}
```

### 2. Detection Function

**File:** `lib/state/utils.ts`

Add a function to detect Opencode compaction summaries:

```typescript
/**
 * Find the last Opencode compaction summary message in the stream.
 * Opencode compaction summaries have:
 *   - role: "assistant"
 *   - summary: true
 *   - mode: "compaction"
 */
export function findLastOpencodeCompactionSummary(
    messages: WithParts[],
): WithParts | null {
    for (let i = messages.length - 1; i >= 0; i--) {
        const msg = messages[i]
        if (!isMessageWithInfo(msg)) continue
        if (msg.info.role !== "assistant") continue
        if (msg.info.summary !== true) continue
        // Check for mode: "compaction" — this is Opencode's marker
        const info = msg.info as WithParts["info"] & { mode?: string }
        if (info.mode === "compaction") {
            return msg
        }
    }
    return null
}
```

### 3. Modified resetOnCompaction

**File:** `lib/state/utils.ts`

Replace the current `resetOnCompaction` with a version that detects and adopts:

```typescript
export function resetOnCompaction(state: SessionState, messages: WithParts[]): void {
    // Check for Opencode compaction summary
    const compactionSummary = findLastOpencodeCompactionSummary(messages)

    if (compactionSummary) {
        // Opencode compaction detected — adopt the summary
        state.lastOpencodeCompactionId = compactionSummary.info.id
        state.lastOpencodeCompactionTimestamp = compactionSummary.info.time.created

        // Clear DCP's own blocks (they're obsolete — compaction summary covers everything)
        state.prune.messages.blocksById.clear()
        state.prune.messages.byMessageId.clear()
        state.prune.messages.activeBlockIds.clear()
        state.prune.messages.activeByAnchorMessageId.clear()
        state.prune.messages.nextBlockId = 1
        state.prune.messages.nextRunId = 1
    } else {
        // No Opencode compaction — use original behavior (blind wipe)
        // This handles non-Opencode compaction scenarios
    }

    // Always reset these (they're transient)
    state.toolParameters.clear()
    state.prune.tools = new Map<string, number>()
    state.messageIds = {
        byRawId: new Map<string, string>(),
        byRef: new Map<string, string>(),
        nextRef: 1,
    }
    state.nudges = {
        contextLimitAnchors: new Set<string>(),
        turnNudgeAnchors: new Set<string>(),
        iterationNudgeAnchors: new Set<string>(),
    }
}
```

### 4. Updated filterCompressedRanges

**File:** `lib/messages/prune.ts`

No changes needed to `filterCompressedRanges` itself. The adopted summary is already in the message stream as a regular message. DCP's pruning only affects messages after the compaction boundary.

### 5. Updated isMessageCompacted

**File:** `lib/state/utils.ts`

The existing `isMessageCompacted` function already handles this correctly:

```typescript
export const isMessageCompacted = (state: SessionState, msg: WithParts): boolean => {
    if (!isMessageWithInfo(msg)) return false

    // Messages before the last Opencode compaction are compacted
    if (msg.info.time.created < state.lastOpencodeCompactionTimestamp) {
        return true
    }

    // Messages with active DCP blocks are compacted
    const pruneEntry = state.prune.messages.byMessageId.get(msg.info.id)
    if (pruneEntry && pruneEntry.activeBlockIds.length > 0) {
        return true
    }
    return false
}
```

No changes needed — the existing logic already works with the adopted timestamp.

---

## Test Plan

### Test File: `tests/adopt-compaction.test.ts`

### Test 1: Opencode Compaction Summary Is Detected

**Purpose:** Verify that `findLastOpencodeCompactionSummary` correctly identifies Opencode's compaction summary.

```typescript
test("findLastOpencodeCompactionSummary detects Opencode compaction summary", () => {
    const messages: WithParts[] = [
        // Regular messages
        { info: { id: "M01", role: "user", time: { created: 1 } } as WithParts["info"], parts: [] },
        { info: { id: "M02", role: "assistant", summary: true, mode: "compaction", time: { created: 2 } } as WithParts["info"], parts: [] },
        { info: { id: "M03", role: "assistant", summary: true, mode: "dcp", time: { created: 3 } } as WithParts["info"], parts: [] },
    ]

    const result = findLastOpencodeCompactionSummary(messages)
    assert.equal(result?.info.id, "M02", "Should find Opencode compaction summary (mode: compaction)")
})
```

### Test 2: resetOnCompaction Adopts Summary

**Purpose:** Verify that `resetOnCompaction` adopts the Opencode compaction summary and clears DCP blocks.

```typescript
test("resetOnCompaction adopts Opencode compaction summary", async () => {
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
        { info: { id: "M01", role: "user", sessionID, time: { created: 1 } } as WithParts["info"], parts: [] },
        { info: { id: "M02", role: "assistant", sessionID, time: { created: 2 } } as WithParts["info"], parts: [] },
        { info: { id: "M03", role: "assistant", sessionID, time: { created: 3 } } as WithParts["info"], parts: [] },
        {
            info: {
                id: "S_compact", role: "assistant", sessionID,
                summary: true, mode: "compaction",
                time: { created: 4 }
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
```

### Test 3: No Ghost Summaries After Compaction

**Purpose:** Verify that after compaction, DCP doesn't create ghost summaries.

```typescript
test("No ghost summaries after Opencode compaction", async () => {
    const state = createSessionState()
    const logger = new Logger(false)
    const config = buildConfig()
    const sessionID = "ses_test_ghost"

    const messages: WithParts[] = [
        { info: { id: "M01", role: "user", sessionID, time: { created: 1 } } as WithParts["info"], parts: [textPart("M01", sessionID, "p1", "Hello")] },
        { info: { id: "M02", role: "assistant", sessionID, time: { created: 2 } } as WithParts["info"], parts: [textPart("M02", sessionID, "p2", "World")] },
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

    // LLM regenerates M02
    messages.push({
        info: { id: "M02", role: "assistant", sessionID, time: { created: 4 } } as WithParts["info"],
        parts: [textPart("M02", sessionID, "p2", "New response")],
    })

    // DCP compresses M02
    createTestBlock(state, {
        startId: "M02", endId: "M02", anchorMessageId: "M02",
        compressMessageId: "M02", summary: "Compressed.",
        messageIds: ["M02"],
    })

    syncCompressionBlocks(state, logger, messages)
    filterCompressedRanges(state, logger, config, messages)

    // Count summaries in the stream
    const summaryCount = messages.filter((m) => m.info.id.startsWith("msg_dcp_summary")).length
    assert.equal(summaryCount, 1, "Only one DCP summary (no ghost summaries)")
})
```

### Test 4: Messages Before Compaction Are Treated As Compacted

**Purpose:** Verify that `isMessageCompacted` correctly treats messages before the compaction timestamp as compacted.

```typescript
test("isMessageCompacted treats pre-compaction messages as compacted", () => {
    const state = createSessionState()
    state.lastOpencodeCompactionTimestamp = 100

    const msgBefore: WithParts = {
        info: { id: "M01", role: "assistant", time: { created: 50 } } as WithParts["info"],
        parts: [],
    }

    const msgAfter: WithParts = {
        info: { id: "M02", role: "assistant", time: { created: 150 } } as WithParts["info"],
        parts: [],
    }

    assert.ok(isMessageCompacted(state, msgBefore), "Message before compaction is compacted")
    assert.equal(isMessageCompacted(state, msgAfter), false, "Message after compaction is not compacted")
})
```

### Test 5: Original resetOnCompaction Behavior Preserved

**Purpose:** Verify that when no Opencode compaction summary is detected, the original blind-wipe behavior is used.

```typescript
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
        { info: { id: "M01", role: "user", time: { created: 1 } } as WithParts["info"], parts: [] },
        { info: { id: "M02", role: "assistant", time: { created: 2 } } as WithParts["info"], parts: [] },
        { info: { id: "M03", role: "assistant", time: { created: 3 } } as WithParts["info"], parts: [] },
    ]

    resetOnCompaction(state, messages)

    // Original behavior: everything is wiped
    assert.equal(state.prune.messages.blocksById.size, 0, "Blocks wiped")
    assert.equal(state.lastOpencodeCompactionId, null, "No compaction summary recorded")
})
```

### Test 6: Integration — Full Compaction Cycle

**Purpose:** End-to-end test simulating the full compaction cycle.

```typescript
test("Full compaction cycle: no context leak", async () => {
    const state = createSessionState()
    const logger = new Logger(false)
    const config = buildConfig()
    const sessionID = "ses_test_full"

    const contextSizes: number[] = []

    for (let cycle = 0; cycle < 3; cycle++) {
        // Initial messages
        const messages: WithParts[] = [
            { info: { id: "M01", role: "user", sessionID, time: { created: 1 } } as WithParts["info"], parts: [textPart("M01", sessionID, "p1", "Hello")] },
            { info: { id: "M02", role: "assistant", sessionID, time: { created: 2 } } as WithParts["info"], parts: [textPart("M02", sessionID, "p2", "World")] },
            { info: { id: "M03", role: "assistant", sessionID, time: { created: 3 } } as WithParts["info"], parts: [textPart("M03", sessionID, "p3", "Foo")] },
            { info: { id: "M04", role: "assistant", sessionID, time: { created: 4 } } as WithParts["info"], parts: [textPart("M04", sessionID, "p4", "Bar")] },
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
```

---

## Implementation Steps

### Step 1: Add State Fields (15 min)

**File:** `lib/state/types.ts`

Add `lastOpencodeCompactionId` and `lastOpencodeCompactionTimestamp` to `SessionState`.

**File:** `lib/state/utils.ts`

Update `createSessionState()` to initialize the new fields:

```typescript
export function createSessionState(): SessionState {
    return {
        // ... existing fields ...
        lastOpencodeCompactionId: null,
        lastOpencodeCompactionTimestamp: 0,
    }
}
```

### Step 2: Add Detection Function (15 min)

**File:** `lib/state/utils.ts`

Add `findLastOpencodeCompactionSummary()` function.

### Step 3: Modify resetOnCompaction (30 min)

**File:** `lib/state/utils.ts`

Replace `resetOnCompaction` with the new version that detects and adopts.

**Breaking change:** The function signature changes from `resetOnCompaction(state)` to `resetOnCompaction(state, messages)`.

**Update all callers:**
- `lib/messages/sync.ts` — if it calls `resetOnCompaction`
- `lib/compress/pipeline.ts` — if it calls `resetOnCompaction`
- Any other files that import and call `resetOnCompaction`

### Step 4: Add Tests (45 min)

**File:** `tests/adopt-compaction.test.ts`

Create the test file with all 6 tests from the test plan above.

### Step 5: Run Existing Tests (15 min)

Run all existing tests to ensure no regressions:

```bash
npx tsx --test tests/*.test.ts
```

### Step 6: Update Documentation (15 min)

Update `dcp-vs-opencode-compaction.md` to reflect the implementation.

---

## Total Estimated Time: ~2 hours

## Risk Assessment

| Risk | Likelihood | Mitigation |
|------|-----------|------------|
| Breaking change to `resetOnCompaction` signature | High | Update all callers, add deprecation warning |
| Opencode compaction summary format changes | Low | Check for `mode: "compaction"` — stable marker |
| DCP loses granular compression history | Medium | Acceptable tradeoff — compaction summary covers the same content |
| Edge case: multiple compaction summaries in stream | Low | `findLastOpencodeCompactionSummary` returns the last one |

---

## Rollback Plan

If the fix causes issues:

1. Revert the `resetOnCompaction` change
2. Revert the state type changes
3. The existing `resetOnCompaction(state)` signature is preserved for callers that don't pass `messages`

---

## Success Criteria

1. All 6 tests pass
2. All existing tests pass
3. No ghost summaries after Opencode compaction
4. Context stays bounded across compaction cycles
5. `isMessageCompacted` correctly treats pre-compaction messages as compacted
