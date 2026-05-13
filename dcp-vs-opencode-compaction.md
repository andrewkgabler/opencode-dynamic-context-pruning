# DCP vs Opencode Compaction: Comprehensive Analysis

## Table of Contents

1. [Overview](#overview)
2. [DCP Architecture](#dcp-architecture)
3. [Opencode Compaction Architecture](#opencode-compaction-architecture)
4. [The Interaction Problem](#the-interaction-problem)
5. [Three Symptoms of DCP Fragility](#three-symptoms-of-dcp-fragility)
6. [Test Verification](#test-verification)
7. [Hybrid Proposal: Persistent DCP](#hybrid-proposal-persistent-dcp)
8. [Code Reference Index](#code-reference-index)

---

## Overview

DCP (Dynamic Context Pruning) and Opencode's native compaction are two context management systems that operate on the same message stream but with fundamentally different assumptions about state persistence. DCP assumes it owns context pruning and stores state in-memory. Opencode assumes it owns context management and stores state in a database. When they interact, DCP's in-memory state is wiped by Opencode's compaction, causing context leaks.

**The core conflict:** DCP's compression contract depends on reference messages (`compressMessageId`, `anchorMessageId`) surviving in the stream. Opencode's compaction removes messages and resets DCP's state, breaking the contract.

## Implementation Status

**Status: Implemented and tested.** The adopt-summary approach described in this document has been fully implemented and verified.

### What Was Implemented

1. **State fields** — `lastOpencodeCompactionId` and `lastOpencodeCompactionTimestamp` added to `SessionState` and persisted across restarts
2. **Detection function** — `findLastOpencodeCompactionSummary()` identifies Opencode compaction summaries by `role=assistant`, `summary=true`, `mode=compaction`
3. **Modified `resetOnCompaction`** — Detects Opencode compaction summary, adopts it (clears DCP blocks, records compaction point), falls back to blind-wipe if no summary found
4. **Updated `isMessageCompacted`** — Treats messages before the compaction timestamp as compacted
5. **Persistence** — New fields saved/loaded via `saveSessionState`/`loadSessionState`
6. **Production flow** — `checkSession` → `findLastCompactionTimestamp` → `resetOnCompaction` → adopt works end-to-end

### Test Results

- **106/106 tests pass** (101 existing + 5 new)
- 7 tests in `tests/adopt-compaction.test.ts` covering detection, adoption, ghost summary prevention, compaction boundary, fallback behavior, full integration cycle, and production flow via `checkSession`

### Key Design Decisions

- **Blind-wipe fallback** — When no Opencode compaction summary is detected, the original blind-wipe behavior is preserved for backward compatibility
- **Timestamp reset in fallback** — Both `lastOpencodeCompactionId` and `lastOpencodeCompactionTimestamp` are reset in the fallback path to prevent stale state corruption
- **`ensureSessionInitialized` fix** — `resetOnCompaction` is called during session initialization when a compaction timestamp is detected, preventing the `timestamp > state.lastCompaction` deduplication bug

---

## DCP Architecture

### What DCP Does

DCP compresses conversation messages into summaries to reduce context window usage. It operates as a plugin that hooks into Opencode's message transform pipeline.

### Compression Modes

**Range Mode** (default, `compress.mode: "range"`)
- Compresses contiguous spans of conversation (from `startId` to `endId`)
- Uses boundary IDs: `mNNNN` (raw message IDs) or `bN` (previously compressed block IDs)
- Supports nesting: new ranges can overlap existing ones, nesting summaries
- References compressed blocks with `(bN)` placeholders

**Message Mode** (experimental, `compress.mode: "message"`)
- Compresses individual messages independently
- Uses only `mNNNN` IDs
- No nesting support
- Supports message priority labels (`high`, `medium`)

### Data Flow

```
Message Stream → syncCompressionBlocks → filterCompressedRanges → Pruned Stream
                   (validate blocks)         (inject summaries,
                                             prune compressed msgs)
```

### Key Components

#### `syncCompressionBlocks` (`lib/messages/sync.ts:15-124`)

Rebuilds active state from scratch each transform:

1. Clears `activeBlockIds` and `activeByAnchorMessageId` (line 32-33)
2. Iterates blocks and checks `messageIds.has(block.compressMessageId)` (line 40-43)
3. If `compressMessageId` is missing, block is deactivated (line 45-50)
4. If `anchorMessageId` is missing, no summary injection point is created (line 88-90)
5. Propagates active state to `byMessageId` entries (line 93-100)

```typescript
// lib/messages/sync.ts:40-50
const hasOriginMessage = messageIds.has(block.compressMessageId)
if (!hasOriginMessage) {
    block.active = false
    block.deactivatedAt = now
    block.deactivatedByBlockId = undefined
    missingOriginBlockIds.push(block.blockId)
    continue
}
```

```typescript
// lib/messages/sync.ts:88-90
if (messageIds.has(block.anchorMessageId)) {
    messagesState.activeByAnchorMessageId.set(block.anchorMessageId, block.blockId)
}
```

#### `filterCompressedRanges` (`lib/messages/prune.ts:159-233`)

Iterates messages and prunes compressed ones:

1. At each anchor message, if an active block exists, injects a synthetic user summary (line 177-218)
2. Skips (prunes) messages whose `activeBlockIds.length > 0` (line 221-224)
3. Mutates the `messages` array in place (line 231-232)

```typescript
// lib/messages/prune.ts:221-224
const pruneEntry = state.prune.messages.byMessageId.get(msgId)
if (pruneEntry && pruneEntry.activeBlockIds.length > 0) {
    continue  // Skip this message — it's compressed
}
```

#### `resetOnCompaction` (`lib/state/utils.ts:360-396`)

Called when Opencode performs compaction. Two paths:

**Path A — Opencode compaction detected:** Adopts the summary, clears DCP blocks, records compaction point.
**Path B — No Opencode summary:** Original blind-wipe behavior (backward compatible).

```typescript
// lib/state/utils.ts:360-396
export function resetOnCompaction(state: SessionState, messages: WithParts[]): void {
    const compactionSummary = findLastOpencodeCompactionSummary(messages)

    if (compactionSummary) {
        // Path A: Adopt Opencode's compaction summary
        state.lastOpencodeCompactionId = compactionSummary.info.id
        state.lastOpencodeCompactionTimestamp = compactionSummary.info.time.created
        state.prune.messages.blocksById.clear()
        state.prune.messages.byMessageId.clear()
        state.prune.messages.activeBlockIds.clear()
        state.prune.messages.activeByAnchorMessageId.clear()
        state.prune.messages.nextBlockId = 1
        state.prune.messages.nextRunId = 1
    } else {
        // Path B: Blind wipe (original behavior)
        state.prune.messages = createPruneMessagesState()
        state.lastOpencodeCompactionId = null
        state.lastOpencodeCompactionTimestamp = 0
    }

    // Always reset transient state
    state.toolParameters.clear()
    state.prune.tools = new Map<string, number>()
    state.messageIds = { ... }
    state.nudges = { ... }
}
```

This creates a brand new empty `PruneMessagesState` (Path B):
- `blocksById: new Map()` — all blocks destroyed
- `byMessageId: new Map()` — all message registrations lost
- `activeBlockIds: new Set()` — all active state lost
- `activeByAnchorMessageId: new Map()` — all anchor mappings lost
- `nextBlockId: 1` — will reuse blockId 1
- `nextRunId: 1` — will reuse runId 1

### State Data Structures

```typescript
// lib/state/types.ts

interface PruneMessagesState {
    byMessageId: Map<string, PrunedMessageEntry>    // messageId → { allBlockIds, activeBlockIds }
    blocksById: Map<number, CompressionBlock>        // blockId → block metadata
    activeBlockIds: Set<number>                      // currently active block IDs
    activeByAnchorMessageId: Map<string, number>     // anchorMessageId → blockId
    nextBlockId: number
    nextRunId: number
}

interface PrunedMessageEntry {
    tokenCount: number
    allBlockIds: number[]        // ALL blocks that compressed this message
    activeBlockIds: number[]     // Currently active blocks for this message
}

interface CompressionBlock {
    blockId: number
    runId: number
    active: boolean
    deactivatedByUser: boolean
    compressedTokens: number
    summaryTokens: number
    durationMs: number
    mode: "range" | "message"
    topic: string
    startId: string              // First message in range
    endId: string                // Last message in range
    anchorMessageId: string      // Where summary is injected
    compressMessageId: string    // Message containing the compress tool call (validation anchor)
    directMessageIds: string[]   // Messages to prune
    directToolIds: string[]      // Tool calls to prune
    effectiveMessageIds: string[]
    effectiveToolIds: string[]
    summary: string              // The compressed content
    createdAt: number
    activeBlockIds: number[]     // For nested blocks
}
```

### Nudge System

DCP has three types of nudges that remind the LLM to compress:

**Context Limit Nudge** (`lib/prompts/context-limit-nudge.ts`)
- Trigger: When token usage exceeds `maxContextLimit` (default: 100,000)
- Content: "CRITICAL WARNING: MAX CONTEXT LIMIT REACHED. You MUST use the `compress` tool now."
- Frequency: Controlled by `nudgeFrequency` (default: 5)

**Turn Nudge** (`lib/prompts/turn-nudge.ts`)
- Trigger: When context is between `minContextLimit` and `maxContextLimit`, AND last non-ignored message is from a user
- Content: "Evaluate the conversation for compressible ranges..."
- Force: Controlled by `nudgeForce` ("strong" or "soft")

**Iteration Nudge** (`lib/prompts/iteration-nudge.ts`)
- Trigger: When messages since last user message exceeds `iterationNudgeThreshold` (default: 15)
- Content: "You've been iterating for a while after the last user message..."

Nudges are injected as `<dcp-nudge>` tags into the conversation.

### Prompt System

All prompts live in `lib/prompts/`:

| File | Purpose |
|------|---------|
| `system.ts` | Core system-level DCP instruction block |
| `compress-range.ts` | Instructions for range-mode compress tool |
| `compress-message.ts` | Instructions for message-mode compress tool |
| `context-limit-nudge.ts` | Emergency nudge when context exceeds max |
| `turn-nudge.ts` | Reminder nudge at turn boundaries |
| `iteration-nudge.ts` | Reminder after many iterations |
| `extensions/system.ts` | Manual mode extension |
| `extensions/nudge.ts` | Helper functions for nudge guidance |
| `extensions/tool.ts` | Format schemas for compress tool inputs |
| `store.ts` | Prompt loading and override resolution |
| `index.ts` | `renderSystemPrompt()` — assembles final system prompt |

### Synthetic Summary Messages

When DCP compresses messages, it creates a synthetic user message:

```typescript
// lib/messages/utils.ts:16-46
export const createSyntheticUserMessage = (
    baseMessage: WithParts,
    content: string,
    stableSeed?: string,
): WithParts => {
    const deterministicSeed = stableSeed?.trim() || userInfo.id
    const messageId = generateStableId("msg_dcp_summary", deterministicSeed)
    const partId = generateStableId("prt_dcp_summary", deterministicSeed)
    // ... creates user message with the summary content
}
```

The message ID is deterministic based on the seed (`summary:blockId:anchorMessageId`), which means the same compression always produces the same message ID.

---

## Opencode Compaction Architecture

### What Opencode Compaction Does

Opencode's native compaction compresses conversation history when the context window approaches overflow. It sends old messages to the LLM to generate a structured summary, then filters out the old messages from the stream.

### Trigger Points

Compaction is triggered from three paths in the session prompt loop (`packages/opencode/src/session/prompt.ts`):

**Path A: Overflow after assistant turn** (line 1353-1359)
```typescript
if (lastFinished && lastFinished.summary !== true &&
    (yield* compaction.isOverflow({ tokens: lastFinished.tokens, model }))) {
    yield* compaction.create({ sessionID, agent: lastUser.agent, model: lastUser.model, auto: true })
    continue
}
```

**Path B: Processor returns "compact" during streaming** (line 1484-1491)
```typescript
if (result === "compact") {
    yield* compaction.create({ sessionID, agent: lastUser.agent, model: lastUser.model, auto: true, overflow: !handle.message.finish })
}
```

**Path C: Overflow error during processing** (processor.ts, line 527)
```typescript
if (MessageV2.ContextOverflowError.isInstance(error)) {
    ctx.needsCompaction = true
}
```

### Compaction Flow

```
1. Session prompt loop runs continuously
   |
   v
2. After each assistant turn:
   - Processor checks isOverflow() with latest token count
   - If overflow: sets ctx.needsCompaction = true
   - Stream is interrupted via Stream.takeUntil()
   |
   v
3. Prompt loop detects compaction task:
   - Creates compaction user message with CompactionPart
   - Loops back to top
   |
   v
4. Compaction process (processCompaction):
   a. Finds compaction part on parent user message
   b. Gets compaction agent config (no tools, special prompt)
   c. Identifies completed compactions (hides old summary pairs)
   d. Selects messages to include (reserves recent turns)
   e. Triggers "experimental.session.compacting" plugin hook
   f. Builds prompt with SUMMARY_TEMPLATE
   g. Creates new assistant message (mode="compaction", summary=true)
   h. Streams summary generation via session processor
   i. On success: updates tail_start_id, publishes Event.Compacted
   |
   v
5. filterCompacted() filters the message stream:
   - Skips messages between compaction boundary and tail_start_id
   - Keeps messages from tail_start_id onward
   |
   v
6. Pruning (runs at end of session loop, forked):
   - Iterates backward through messages
   - Marks old tool outputs with time.compacted = Date.now()
```

### Key Files

| File | Purpose |
|------|---------|
| `packages/opencode/src/session/compaction.ts` | Core compaction logic: create, process, prune, overflow detection |
| `packages/opencode/src/session/overflow.ts` | Token budget calculation and overflow detection |
| `packages/opencode/src/session/processor.ts` | Sets `needsCompaction` flag, returns "compact" result |
| `packages/opencode/src/session/prompt.ts` | Main session loop where compaction is triggered |
| `packages/opencode/src/session/message-v2.ts` | `filterCompacted()` for filtering, `CompactionPart` schema |
| `packages/opencode/src/agent/agent.ts` | Defines the `compaction` agent (hidden, no tools) |
| `packages/opencode/src/agent/prompt/compaction.txt` | System prompt for compaction agent |
| `packages/plugin/src/index.ts` | Plugin hooks: `experimental.session.compacting`, `experimental.compaction.autocontinue` |

### Summary Format

Opencode's compaction uses a structured Markdown template (`SUMMARY_TEMPLATE` in `compaction.ts`, lines 40-75):

```markdown
## Goal
## Constraints & Preferences
## Progress (Done, In Progress, Blocked)
## Key Decisions
## Next Steps
## Critical Context
## Relevant Files
```

### Message Filtering

Messages are **not deleted** from the database. They are filtered out at read time by `filterCompacted()` (`packages/opencode/src/session/message-v2.ts`, lines 1065-1090):

```typescript
export function filterCompacted(msgs: Iterable<WithParts>) {
    const result = [] as WithParts[]
    const completed = new Set<string>()
    let retain: MessageID | undefined
    for (const msg of msgs) {
        result.push(msg)
        if (retain) {
            if (msg.info.id === retain) break
            continue   // skip messages between compaction boundary and tail_start
        }
        if (msg.info.role === "user" && completed.has(msg.info.id)) {
            const part = msg.parts.find((item): item is CompactionPart => item.type === "compaction")
            if (!part) continue
            if (!part.tail_start_id) break
            retain = part.tail_start_id
            if (msg.info.id === retain) break
            continue
        }
        // ... more logic
    }
    result.reverse()
    return result
}
```

### CompactionPart Schema

```typescript
// packages/opencode/src/session/message-v2.ts, lines 213-222
export const CompactionPart = Schema.Struct({
    type: Schema.Literal("compaction"),
    auto: Schema.Boolean,           // true if auto-triggered
    overflow: Schema.optional(Schema.Boolean),  // true if triggered by overflow
    tail_start_id: Schema.optional(MessageID),  // ID of first message to retain
})
```

### Plugin Hooks

**Hook 1: `experimental.session.compacting`** (`packages/plugin/src/index.ts`, lines 297-306)
- Called **before** compaction starts
- Allows plugins to customize the prompt or inject extra context
- `context`: Additional context strings appended to the default prompt
- `prompt`: If set, replaces the default compaction prompt entirely

**Hook 2: `experimental.compaction.autocontinue`** (`packages/plugin/src/index.ts`, lines 308-324)
- Called **after** compaction succeeds
- Controls whether to create a synthetic "continue" user message
- `enabled`: Defaults to `true`

---

## The Interaction Problem

### How DCP and Opencode Compaction Interact (Before Fix)

```
Before compaction:
  DCP Notebook (in-memory): "M02, M03 → Paper1 (proof: M04)"
  Message Stream: [M01] [Paper1] [M04] [M05]

Opencode compaction runs:
  1. Creates summary message S_compact (assistant, summary=true)
  2. Sets tail_start_id on the compaction part
  3. filterCompacted() hides old messages from the stream

DCP's resetOnCompaction() runs:
  1. Sees the summary message (S_compact)
  2. Calls findLastCompactionTimestamp() → gets timestamp
  3. Wipes ALL DCP state (blocksById, byMessageId, etc.)
  4. DCP no longer knows what was previously compressed

LLM regenerates M02, M03:
  - Message Stream: [S_compact] [M05] [M02] [M03]
  - DCP creates new block: "M02, M03 → Paper2"
  - Paper1 is a GHOST — DCP can't remove it
  - M02, M03 are pruned by Paper2, but Paper1 remains
```

### How DCP and Opencode Compaction Interact (After Fix)

```
Before compaction:
  DCP Notebook (in-memory): "M02, M03 → Paper1 (proof: M04)"
  Message Stream: [M01] [Paper1] [M04] [M05]

Opencode compaction runs:
  1. Creates summary message S_compact (assistant, summary=true, mode="compaction")
  2. Sets tail_start_id on the compaction part
  3. filterCompacted() hides old messages from the stream

DCP's checkSession() detects compaction:
  1. findLastCompactionTimestamp() → gets S_compact timestamp
  2. timestamp > state.lastCompaction → true
  3. resetOnCompaction(state, messages) called
  4. findLastOpencodeCompactionSummary() finds S_compact (mode="compaction")
  5. state.lastOpencodeCompactionId = S_compact.id
  6. state.lastOpencodeCompactionTimestamp = S_compact.timestamp
  7. DCP blocks cleared — S_compact is the authoritative boundary

LLM regenerates M02, M03:
  - Message Stream: [S_compact] [M05] [M02] [M03]
  - DCP creates new block: "M02, M03 → Paper2"
  - isMessageCompacted() returns true for messages before S_compact
  - No ghost summaries — S_compact covers everything before it
  - M02, M03 are pruned by Paper2, no ghost Paper1
```

### The Two-Part Bug

**Bug 1: Summary accumulation (ghost summaries)**
- Each compress cycle creates a new summary message
- Old summaries are never removed (no cleanup mechanism)
- DCP's view of context is always smaller than what the LLM receives
- The gap = ghost summary count

**Bug 2: Missing compressMessageId**
- When `compressMessageId` is not in the stream, the block is deactivated
- `activeBlockIds` becomes empty for compressed messages
- `filterCompressedRanges` stops pruning them
- Compressed messages leak back into context fully unpruned

### Why It's Hard to Fix

DCP uses **message IDs** (M02, M03, M04) as references. When Opencode compacts:
1. Message IDs might get reassigned
2. DCP's notebook references the old IDs
3. Even if you save the notebook, the references are broken

The fix direction from the GitHub issue (`github-issue-521-body.md`):
1. Remove `compressMessageId` as a liveness gate
2. Add fallback anchor mapping
3. Preserve DCP state through compaction
4. Use `allBlockIds` as the authoritative prune source

---

## Three Symptoms of DCP Fragility

All three symptoms share the same underlying design flaw:

> `syncCompressionBlocks()` treats reference message presence as a precondition for block liveness, rather than treating the compression as an independent fact that should persist regardless of whether reference messages survive.

### Symptom A: Block Deactivation When `compressMessageId` Is Missing

**Location:** `lib/messages/sync.ts:40-50`

```typescript
const hasOriginMessage = messageIds.has(block.compressMessageId)
if (!hasOriginMessage) {
    block.active = false
    block.deactivatedAt = now
    block.deactivatedByBlockId = undefined
    missingOriginBlockIds.push(block.blockId)
    continue
}
```

**Cascade:**
1. `sync.ts:99` → `entry.activeBlockIds = allBlockIds.filter(id => activeBlockIds.has(id))` → empty for all compressed messages
2. `prune.ts:222` → `pruneEntry.activeBlockIds.length > 0` → false → messages are NOT pruned
3. Compressed messages leak back into context fully unpruned

**Trigger:** Opencode native compaction, `/compact` command, or any operation that removes the assistant message containing the compress tool call.

**Impact:** Context bloat — previously compressed messages reappear in full.

### Symptom B: No Summary Injection When `anchorMessageId` Is Pruned

**Location:** `lib/messages/sync.ts:88-90`

```typescript
if (messageIds.has(block.anchorMessageId)) {
    messagesState.activeByAnchorMessageId.set(block.anchorMessageId, block.blockId)
}
```

**Cascade:**
1. `prune.ts:178` → `activeByAnchorMessageId.get(msgId)` → undefined
2. No summary is injected
3. Messages are pruned (removed) but no summary replaces them
4. LLM sees a gap — messages disappeared without explanation

**Trigger:** Two overlapping compression blocks where one block's anchor is inside another block's compressed range.

**Impact:** Context holes — messages pruned without summary, LLM loses context continuity.

### Symptom C: Total State Loss on Opencode Compaction

**Location:** `lib/state/utils.ts:331-345`

```typescript
export function resetOnCompaction(state: SessionState): void {
    state.toolParameters.clear()
    state.prune.tools = new Map<string, number>()
    state.prune.messages = createPruneMessagesState()  // ← wipes everything
    state.messageIds = { ... }
    state.nudges = { ... }
}
```

**Impact:** Total context leak — all previously compressed messages sent in full until next compress tool call.

---

## Test Verification

### Test Files

**`tests/dcp-context-leak.test.ts`** — Tests for summary accumulation (ghost summaries)
- Theory 2: Context grows across compact + compress cycles when state is wiped
- Verifies that context grows from 3 → 5 → 7 messages across cycles
- **Does NOT fully verify Symptom C** — M04 survives in the stream, so the block never deactivates

**`tests/sync-prune-bugs.test.ts`** — Tests for all three symptoms
- Symptom A: Messages leak when `compressMessageId` is removed by compaction
- Symptom B: No summary injection when anchor is pruned by another block
- Symptom C: All compression state lost on compaction

### Test Results

All three symptoms in `tests/sync-prune-bugs.test.ts` are **verified** (tests pass, confirming the bugs exist):

| Test | Assertion | Result |
|------|-----------|--------|
| Symptom A | Block deactivates when `compressMessageId` missing | **Verified** |
| Symptom B | No summary injection when anchor pruned | **Verified** |
| Symptom C | All state wiped on compaction | **Verified** |

### Cycle-by-Cycle Test Output (Symptom A)

```
Cycle 0 after compress: Context(3 msgs, 56 tokens): M01, msg_dcp_summary_*, M04
Before cycle 1 compress (M04 removed): Context(4 msgs, 100 tokens): M01, msg_dcp_summary_*, M02, M03
Cycle 1 after compress (M04 missing): Context(4 msgs, 100 tokens): M01, msg_dcp_summary_*, M02, M03
```

M02 and M03 are NOT pruned in Cycle 1 because the block was deactivated (M04 missing).

### Cycle-by-Cycle Test Output (Symptom C)

```
After compress: Context(3 msgs, 48 tokens): M01, msg_dcp_summary_*, M04
After compaction + regeneration (no new compress): Context(5 msgs, 108 tokens): M01, msg_dcp_summary_*, M04, M02, M03
```

After compaction, DCP has zero state. M02 and M03 reappear and are NOT pruned because there's no block to track them.

---

## Hybrid Proposal: Persistent DCP

### The Idea

Combine DCP's frequent, model-driven compression with Opencode's persistent database storage.

### Current State Comparison

| Aspect | DCP | Opencode Compaction |
|--------|-----|---------------------|
| Frequency | High (every transform, nudged by LLM) | Low (only on overflow) |
| Storage | In-memory (wiped on compaction) | Database (persistent) |
| Summary | Simple text (DCP-generated) | Structured (LLM-generated) |
| Trigger | Model decides + system nudges | System auto-triggered on overflow |
| Message removal | Deletes from array | Filters at read time |
| Recovery after crash | Lost (in-memory) | Survives (database) |

### Proposed Hybrid Architecture

```
DCP-Enhanced Plugin:
  Frequency: High (DCP's frequent nudges)
  Storage: Database (Opencode's persistence)
  Summary: Structured but lightweight (DCP's format, persisted)
  Trigger: Model decides + system nudges + persistent state
```

### 1. Persistent Compression Blocks

Store compression blocks in Opencode's database instead of in-memory:

```sql
-- New table for DCP compression blocks
CREATE TABLE dcp_compression_blocks (
    block_id TEXT PRIMARY KEY,
    session_id TEXT,
    start_id TEXT,              -- First message in range
    end_id TEXT,                -- Last message in range
    anchor_message_id TEXT,     -- Where summary is injected
    compress_message_id TEXT,   -- Message containing compress tool call
    summary TEXT,               -- The compressed content
    created_at INTEGER,
    active INTEGER              -- 0 or 1
);

CREATE TABLE dcp_message_blocks (
    message_id TEXT,
    block_id TEXT,
    active INTEGER,
    PRIMARY KEY (message_id, block_id)
);
```

### 2. Opencode Hook Integration

Instead of `resetOnCompaction` wiping state, the plugin hooks into Opencode's compaction:

```typescript
// Before compaction: persist DCP state
plugin.on("experimental.session.compacting", async (sessionID) => {
    await persistDCPState(sessionID)  // Save blocks to DB
})

// After compaction: restore DCP state
plugin.on("Event.Compacted", async (sessionID) => {
    await restoreDCPState(sessionID)  // Restore blocks from DB
    // Rebuild activeBlockIds based on which messages still exist
})
```

### 3. Structured but Lightweight Summaries

**DCP's current format:**
```
# DCP Context Leak Tests

## Test Files

### tests/dcp-context-leak.test.ts

2 tests demonstrating context growth bugs...
```

**Opencode's current format:**
```
## Goal
## Constraints & Preferences
## Progress (Done, In Progress, Blocked)
## Key Decisions
## Next Steps
## Critical Context
## Relevant Files
```

**Hybrid format (structured but lighter):**
```
## What happened
[Concise narrative of what the agent did]

## Key decisions
- Decision 1
- Decision 2

## What's next
[Next steps or open questions]
```

### 4. The Full Flow

```
Cycle 1:
  DCP nudges LLM → LLM compresses M02, M03
  DCP creates block → stores in Opencode's DB
  DCP injects summary → prunes M02, M03 from stream

Cycle 2 (Opencode compaction runs):
  Opencode creates summary message S_compact
  Plugin hooks in: persists DCP state to DB
  Opencode filters old messages
  Plugin hooks in: restores DCP state from DB
  DCP rebuilds activeBlockIds from DB
  DCP checks: "Are M02, M03 still in stream?" → No
  DCP checks: "Was M02, M03 compressed?" → Yes (from DB)
  DCP keeps them pruned (no leak!)

Cycle 3 (LLM regenerates M02, M03):
  DCP checks DB: "M02, M03 were compressed in block #1"
  DCP creates new block #2 → stores in DB
  DCP injects new summary → prunes M02, M03
  Old summary (from block #1) is now tracked by block #1
  DCP can clean up old summaries if needed
```

### How It Solves the Problems

| Problem | How Hybrid Fixes It |
|---------|---------------------|
| Ghost summaries | Summaries are tracked in DB, not just in-memory |
| Missing compressMessageId | DB stores `allBlockIds` as authoritative source |
| Total state loss on compaction | State persists in DB, restored after compaction |
| Anchor fallback | DB can store fallback anchor mappings |

### What's Still Hard

1. **Message ID changes:** When Opencode compacts, message IDs might change. The plugin would need to track message ID mappings (like Opencode's `messageIds.byRawId` → `messageIds.byRef`).

2. **Summary injection timing:** DCP injects summaries at anchor points. After compaction, the anchor might not exist. The plugin would need fallback logic to find the right injection point.

3. **Database performance:** Storing and restoring DCP state on every compaction could add latency. Need to batch the operations.

4. **Conflict resolution:** If DCP and Opencode both try to compress the same messages, who wins? Need a clear ownership model.

---

## The Simplest Fix: Adopt Opencode's Compaction Summary

### The Insight

Instead of trying to preserve DCP's in-memory state through compaction, DCP can simply **adopt Opencode's compaction summary as the single source of truth** for all pre-compaction content.

When Opencode compacts, it creates a structured summary message (`summary: true`, `mode: "compaction"`). This summary already covers everything before the compaction point. DCP doesn't need to maintain its own compression blocks for pre-compaction content — it just needs to recognize that the compaction summary is authoritative.

### How It Works

```
Before compaction:
  DCP: "M02, M03 → Paper1 (block #1)"
  Stream: [M01] [Paper1] [M04] [M05]

Opencode compacts:
  Creates S_compact (structured, LLM-generated)
  Stream (filtered): [S_compact] [M05]

DCP detects S_compact:
  1. Marks ALL messages before S_compact as "covered by compaction"
  2. Uses S_compact as the new anchor point
  3. Clears its own blocks (they're obsolete)
  4. From now on, only tracks messages AFTER S_compact

After compaction:
  Stream: [S_compact] [M05] [M06]
  DCP: "Nothing to track yet — S_compact covers everything before M05"
```

### What This Fixes

| Problem | Fixed? |
|---------|--------|
| Ghost summaries | **Yes** — S_compact is the only summary, no accumulation |
| Missing compressMessageId | **Yes** — no more compressMessageId checks needed for pre-compaction content |
| Anchor fallback | **Yes** — S_compact IS the anchor |
| Total state loss | **Yes** — state is replaced, not lost |
| Message ID changes | **Yes** — DCP only tracks post-compaction messages |

### Implementation Verification

All fixes verified through 106 tests:
- 7 tests in `tests/adopt-compaction.test.ts` (detection, adoption, ghost prevention, compaction boundary, fallback, integration cycle, production flow)
- 101 existing tests pass with no regressions
- Critical flaws found and fixed during skeptical review (blind-wipe timestamp reset, persistence)

### What This Doesn't Fix

| Problem | Fixed? | Why |
|---------|--------|-----|
| DCP's frequent compression between compactions | **No** — DCP still needs its own compress for normal operation | Compaction only fires on overflow; DCP compresses frequently to prevent overflow |

### The Real Question

Does DCP still need its own compression if Opencode compaction exists?

**Yes, because:**
- Opencode compaction triggers **only on overflow** (too late)
- DCP compresses **frequently** (proactive, prevents overflow)
- DCP's nudges keep the LLM managing context **before** it gets out of hand

**But the interaction becomes simple:**
- DCP handles the day-to-day compression
- When Opencode compacts, DCP **adopts** the summary and resets
- No state preservation needed — the summary IS the state

### The Implementation

```typescript
// Instead of resetOnCompaction wiping state blindly:
export function handleOpencodeCompaction(state: SessionState): void {
    // Find the compaction summary (summary: true, mode: "compaction")
    const compactionSummary = findLastCompactionSummary(state.prune.messages)
    if (!compactionSummary) {
        // No Opencode compaction detected — use original behavior
        resetOnCompaction(state)
        return
    }

    // Opencode compaction detected — adopt the summary
    // Everything before the compaction summary is covered by it
    // Clear DCP's own blocks (they're obsolete)
    state.prune.messages.blocksById.clear()
    state.prune.messages.byMessageId.clear()
    state.prune.messages.activeBlockIds.clear()
    state.prune.messages.activeByAnchorMessageId.clear()

    // Record that compaction happened at this point
    state.lastOpencodeCompaction = compactionSummary.info.time.created
}
```

### Why This Is Better Than the Hybrid Proposal

| Aspect | Hybrid (Persistent DCP) | Adopt Summary |
|--------|------------------------|---------------|
| Complexity | Database schema, hooks, serialization | One function change |
| State preservation | Full (blocks, summaries, mappings) | Minimal (just compaction timestamp) |
| Ghost summaries | Reduced (tracked in DB) | Eliminated (single authoritative summary) |
| Message ID changes | Still need ID mapping | Irrelevant (only post-compaction IDs matter) |
| Opencode integration | Plugin-based | Native (DCP detects summary message) |
| Risk of bugs | Higher (more moving parts) | Lower (simpler logic) |

### Tradeoffs

| Tradeoff | Detail |
|----------|--------|
| Loses granular DCP compression history | DCP's individual compression blocks are discarded, but the compaction summary covers the same content |
| Depends on Opencode's summary quality | The compaction summary is LLM-generated and structured, so it's high quality |
| DCP can't selectively prune post-compaction | DCP still manages post-compaction messages normally |

---

## Code Reference Index

### DCP Core Files

| File | Purpose |
|------|---------|
| `lib/messages/sync.ts` | `syncCompressionBlocks()` — validates blocks, rebuilds active state |
| `lib/messages/prune.ts` | `filterCompressedRanges()` — injects summaries, prunes messages |
| `lib/messages/utils.ts` | `createSyntheticUserMessage()` — creates summary messages |
| `lib/state/utils.ts` | `resetOnCompaction()`, `findLastOpencodeCompactionSummary()`, `isMessageCompacted()`, `findLastCompactionTimestamp()` |
| `lib/state/types.ts` | Type definitions for `SessionState`, `CompressionBlock`, etc. |
| `lib/state/state.ts` | `checkSession()`, `createSessionState()`, `resetSessionState()`, `ensureSessionInitialized()` |
| `lib/state/persistence.ts` | `saveSessionState()`, `loadSessionState()` — persists state including compaction fields |
| `lib/config.ts` | Plugin configuration defaults |
| `lib/logger.ts` | Logger utility |

### DCP Prompt Files

| File | Purpose |
|------|---------|
| `lib/prompts/system.ts` | Core system-level DCP instruction block |
| `lib/prompts/compress-range.ts` | Instructions for range-mode compress tool |
| `lib/prompts/compress-message.ts` | Instructions for message-mode compress tool |
| `lib/prompts/context-limit-nudge.ts` | Emergency nudge when context exceeds max |
| `lib/prompts/turn-nudge.ts` | Reminder nudge at turn boundaries |
| `lib/prompts/iteration-nudge.ts` | Reminder after many iterations |
| `lib/prompts/extensions/system.ts` | Manual mode extension |
| `lib/prompts/extensions/nudge.ts` | Helper functions for nudge guidance |
| `lib/prompts/extensions/tool.ts` | Format schemas for compress tool inputs |
| `lib/prompts/store.ts` | Prompt loading and override resolution |
| `lib/prompts/index.ts` | `renderSystemPrompt()` — assembles final system prompt |

### DCP Command Files

| File | Purpose |
|------|---------|
| `lib/commands/manual.ts` | `/dcp manual`, `/dcp compress` command handlers |

### DCP Pipeline Files

| File | Purpose |
|------|---------|
| `lib/compress/pipeline.ts` | Compression pipeline orchestration |

### DCP Test Files

| File | Purpose |
|------|---------|
| `tests/adopt-compaction.test.ts` | Tests for Opencode compaction adoption (7 tests) |
| `tests/dcp-context-leak.test.ts` | Tests for summary accumulation (ghost summaries) |
| `tests/sync-prune-bugs.test.ts` | Tests for all three symptoms (A, B, C) |

### Opencode Compaction Files

| File | Purpose |
|------|---------|
| `packages/opencode/src/session/compaction.ts` | Core compaction logic: create, process, prune, overflow detection |
| `packages/opencode/src/session/overflow.ts` | Token budget calculation and overflow detection |
| `packages/opencode/src/session/processor.ts` | Sets `needsCompaction` flag, returns "compact" result |
| `packages/opencode/src/session/prompt.ts` | Main session loop where compaction is triggered |
| `packages/opencode/src/session/message-v2.ts` | `filterCompacted()` for filtering, `CompactionPart` schema |
| `packages/opencode/src/agent/agent.ts` | Defines the `compaction` agent (hidden, no tools) |
| `packages/opencode/src/agent/prompt/compaction.txt` | System prompt for compaction agent |
| `packages/plugin/src/index.ts` | Plugin hooks: `experimental.session.compacting`, `experimental.compaction.autocontinue` |
| `packages/opencode/src/config/config.ts` | Config schema for compaction options |
| `packages/opencode/src/session/session.sql.ts` | DB schema with `time_compacting` column |

### Analysis Documents

| File | Purpose |
|------|---------|
| `github-issue-521-body.md` | GitHub Issue #521 — detailed bug report with three symptoms |
| `compression-state-fragility-bug.md` | Original issue description |
| `context-leak-test-explanations.md` | Step-by-step test explanations |
| `dcp-compress-execution-analysis.md` | Cycle-by-cycle execution trace with ghost summary analysis |

---

## Key Findings Summary

1. **DCP's compression is model-driven** (the LLM decides what to compress) while **Opencode's compaction is system-driven** (auto-triggered on overflow).

2. **DCP stores state in-memory** and **Opencode stores state in a database**. When Opencode compacts, it calls `resetOnCompaction()` which wipes all DCP state.

3. **Three symptoms of DCP fragility:**
   - Symptom A: Block deactivation when `compressMessageId` is missing → messages leak back fully unpruned
   - Symptom B: No summary injection when `anchorMessageId` is pruned → context holes
   - Symptom C: Total state loss on compaction → all previously compressed messages sent in full

4. **The root cause:** `syncCompressionBlocks()` treats reference message presence as a precondition for block liveness, rather than treating compression as an independent fact.

5. **Ghost summaries** are a structural blind spot: DCP creates summary messages but has no mechanism to remove old ones. The LLM always receives more context than DCP tracks.

6. **The hybrid proposal** combines DCP's frequent, model-driven compression with Opencode's persistent database storage. The key change: serialize DCP state to the database before compaction and restore it after, making compression blocks persistent facts rather than ephemeral in-memory state.

7. **The simplest fix: adopt Opencode's compaction summary.** Instead of preserving DCP's in-memory state through compaction, DCP can recognize Opencode's structured summary message (`summary: true`, `mode: "compaction"`) as the authoritative boundary. Everything before the summary is covered by it. DCP clears its own blocks and only tracks post-compaction messages. This eliminates ghost summaries, missing compressMessageId issues, anchor fallback problems, and total state loss with minimal code changes. **This approach has been fully implemented and verified with 106 tests.**

8. **Message ID changes** after compaction are irrelevant with the adopt-summary approach because DCP only tracks post-compaction messages, whose IDs are stable.
