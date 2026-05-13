# DCP Compress Execution Analysis: Context Leak Bug

## Overview

This document traces the execution of DCP (Dynamic Context Pruning) `compress` operations across multiple cycles to explain why context grows unboundedly. The bug manifests when compression blocks are created, applied, and then the system state is reset (via compaction or new cycles), causing summary messages to become "ghosts" — untracked messages in the stream that DCP cannot see or prune. Previously-compressed messages (M02, M03) are correctly pruned each cycle; the actual leak is from accumulated ghost summaries.

---

## System Architecture

### Key Components

**`syncCompressionBlocks`** (`lib/messages/sync.ts:15-124`)
- Validates that each compression block's `compressMessageId` still exists in the message stream
- If `compressMessageId` is missing, the block is deactivated (`active = false`)
- Updates `activeBlockIds` (Set of active block IDs) and `activeByAnchorMessageId` (Map from anchor message ID to block ID)
- Propagates active state to `byMessageId` entries (line 93-100)

**`filterCompressedRanges`** (`lib/messages/prune.ts:159-233`)
- Iterates messages in order
- At each anchor message, if an active block exists, injects a synthetic user summary message
- Skips (prunes) messages whose `activeBlockIds.length > 0`
- Mutates the `messages` array in place (line 231-232)

**`resetOnCompaction`** (`lib/state/utils.ts:331-345`)
- Called when Opencode performs compaction (summary generation)
- **Wipes ALL DCP state**: `blocksById`, `byMessageId`, `activeBlockIds`, `activeByAnchorMessageId`, `nextBlockId`, `nextRunId`
- After this call, DCP has no knowledge of any previously created compression blocks

### Data Flow

```
Message Stream → syncCompressionBlocks → filterCompressedRanges → Pruned Stream
                     (validate blocks)         (inject summaries,
                                               prune compressed msgs)
```

---

## Test Setup

### Initial Message Stream

```
M01 (user):     "Investigate the issue"           [500 tokens]
M02 (assistant): "I mapped the code path"          [500 tokens]
M03 (assistant): "I also ran a task tool" + task   [500 tokens]
M04 (assistant): "Final conclusion"                [500 tokens]
```

### Compression Block Configuration

Each cycle creates a compression block with:
- `startId: "M02"` — first message in range
- `endId: "M03"` — last message in range
- `anchorMessageId: "M02"` — where summary is injected
- `compressMessageId: "M04"` — the message containing the compress tool call (validation anchor)
- `messageIds: ["M02", "M03"]` — messages to prune
- `toolIds: ["call-task-1"]` — tool calls to prune

### Expected Behavior (Correct Operation)

If DCP were working correctly across compaction cycles:
1. M02 and M03 are compressed and pruned from the stream
2. A single summary message S01 replaces them
3. After compaction and message regeneration, the SAME compression should persist
4. M02 and M03 should NOT reappear in the context
5. Context should stay bounded at ~3 messages

### Actual Behavior (Bug)

Context grows by 2 messages per cycle because:
1. `resetOnCompaction` wipes all DCP state
2. Each new cycle creates a **fresh** compression block (new `blockId`)
3. The fresh block injects a **new** synthetic summary message
4. Old summary messages from previous cycles remain in the stream
5. M02 and M03 are correctly pruned each cycle, but their summaries accumulate

---

## Cycle-by-Cycle Execution Trace

### Cycle 0 — Initial Compression

**Step 1: Initial message stream**
```
Context: [M01, M02, M03, M04]  (4 messages, ~2000 tokens)
```

**Step 2: Create compression block**
```
Block {
  blockId: 1,
  runId: 1,
  active: false,
  startId: "M02",
  endId: "M03",
  anchorMessageId: "M02",
  compressMessageId: "M04",
  directMessageIds: ["M02", "M03"],
  directToolIds: ["call-task-1"],
  summary: "Cycle 0 compressed."
}
```
- Block is created with `active: false` (default)
- M02 and M03 are registered in `byMessageId` with `allBlockIds: [1]`

**Step 3: `syncCompressionBlocks(state, logger, messages)`**

3.1. Build `messageIds` set from stream: `{"M01", "M02", "M03", "M04"}`

3.2. Check block's `compressMessageId` ("M04") against stream:
```
messageIds.has("M04") → true ✓
```

3.3. Block is activated:
```
block.active = true
messagesState.activeBlockIds.add(1)
messagesState.activeByAnchorMessageId.set("M02", 1)
```

3.4. Propagate to `byMessageId`:
```
byMessageId["M02"].activeBlockIds = [1]
byMessageId["M03"].activeBlockIds = [1]
```

**Step 4: `filterCompressedRanges(state, logger, config, messages)`**

4.1. Iterate messages:

| Message | Has Active Block? | Action |
|---------|-------------------|--------|
| M01 | No (not in byMessageId) | Include |
| M02 | Yes (activeBlockIds=[1]) | **Prune** — inject summary at anchor |
| M03 | Yes (activeBlockIds=[1]) | Prune (already handled by anchor) |
| M04 | No | Include |

4.2. At M02 (anchor), inject synthetic summary:
```
S01 (user): "Cycle 0 compressed."
  id: "msg_dcp_summary_<hash>"
  injected at M02's position in stream
```

4.3. Result:
```
Context: [M01, S01, M04]  (3 messages, ~56 tokens)
         ^^^  ^^^  ^^^
         user summary assistant
```

**Cycle 0 State:**
- `blocksById`: {1: Block{active: true, ...}}
- `activeBlockIds`: {1}
- `activeByAnchorMessageId`: {"M02": 1}
- `byMessageId`: {"M02": {activeBlockIds: [1]}, "M03": {activeBlockIds: [1]}}
- Message stream: [M01, S01, M04]

---

### Compaction Event — State Wipe

**`resetOnCompaction(state)` is called**

This is the root cause of the bug. The function executes:
```typescript
state.prune.messages = createPruneMessagesState()
```

Which creates a **brand new** empty state:
```
blocksById: new Map()          ← ALL blocks destroyed
byMessageId: new Map()         ← ALL message registrations lost
activeBlockIds: new Set()      ← ALL active state lost
activeByAnchorMessageId: new Map() ← ALL anchor mappings lost
nextBlockId: 1                 ← Will reuse blockId 1
nextRunId: 1                   ← Will reuse runId 1
```

**What survives compaction:**
- The message stream itself: [M01, S01, M04] — S01 is a real message in the array
- Opencode's compaction timestamp (`state.lastCompaction`)

**What is lost:**
- Knowledge that M02 and M03 were compressed
- The compression block (blockId 1)
- The mapping that M02's anchor points to a summary

---

### Cycle 1 — Fresh Block, Fresh Summary

**Step 1: Messages reappear (simulating LLM regeneration)**

After compaction, the LLM regenerates M02 and M03 (they reappear in the stream). A new response M10 is also added:
```
Context: [M01, S01, M04, M02, M03, M10]  (6 messages)
```

Note: S01 from Cycle 0 is still in the stream. It was never removed.

**Step 2: Create NEW compression block**

```
Block {
  blockId: 1,        ← Reuses blockId 1 (state was reset)
  runId: 1,          ← Reuses runId 1
  active: false,     ← Starts inactive
  startId: "M02",
  endId: "M03",
  anchorMessageId: "M02",
  compressMessageId: "M04",
  directMessageIds: ["M02", "M03"],
  summary: "Cycle 1 compressed."    ← NEW summary text
}
```

This is a **different block instance** from Cycle 0, even though it has the same `blockId: 1`. The `summary` field contains "Cycle 1 compressed." not "Cycle 0 compressed."

**Step 3: `syncCompressionBlocks(state, logger, messages)`**

3.1. `messageIds` set: `{"M01", "M02", "M03", "M04", "M05", "M10"}`
    (Note: S01 is a synthetic message with a different ID pattern)

3.2. Check block's `compressMessageId` ("M04") against stream:
```
messageIds.has("M04") → true ✓
```

3.3. Block is activated (same as Cycle 0):
```
block.active = true
messagesState.activeBlockIds.add(1)
messagesState.activeByAnchorMessageId.set("M02", 1)
```

3.4. Propagate to `byMessageId`:
```
byMessageId["M02"].activeBlockIds = [1]
byMessageId["M03"].activeBlockIds = [1]
```

**Step 4: `filterCompressedRanges(state, logger, config, messages)`**

4.1. Iterate messages:

| Message | Has Active Block? | Action |
|---------|-------------------|--------|
| M01 | No | Include |
| S01 | No (not in byMessageId) | Include ← **OLD SUMMARY PERSISTS** |
| M04 | No | Include |
| M02 | Yes (activeBlockIds=[1]) | **Prune** — inject NEW summary |
| M03 | Yes (activeBlockIds=[1]) | Prune |
| M10 | No | Include |

4.2. At M02 (anchor), inject synthetic summary:
```
S02 (user): "Cycle 1 compressed."
  id: "msg_dcp_summary_<different_hash>"
  injected at M02's position in stream
```

4.3. Result:
```
Context: [M01, S01, M04, S02, M10]  (5 messages)
         ^^^  ^^^  ^^^  ^^^  ^^^
         user old   user  new
         msg      summary msg  summary
```

**Cycle 1 State:**
- `blocksById`: {1: Block{active: true, summary: "Cycle 1 compressed."}}
- `activeBlockIds`: {1}
- `activeByAnchorMessageId`: {"M02": 1}
- Message stream: [M01, S01, M04, S02, M10]

**Key observation:** S01 from Cycle 0 is still present. It was never pruned because it's a regular user message in the stream — DCP has no mechanism to remove old summaries.

---

### Cycle 2 — Pattern Repeats

**Step 1: M02, M03 reappear again + new response M11**
```
Context: [M01, S01, M04, S02, M10, M02, M03, M11]  (8 messages)
```

**Step 2: Create NEW compression block (blockId: 1 again)**
```
summary: "Cycle 2 compressed."
```

**Step 3: `syncCompressionBlocks`** — M04 is in stream → block activated

**Step 4: `filterCompressedRanges`**

| Message | Action |
|---------|--------|
| M01 | Include |
| S01 | Include ← Cycle 0 summary |
| M04 | Include |
| S02 | Include ← Cycle 1 summary |
| M10 | Include |
| M02 | Prune → inject S03 |
| M03 | Prune |
| M11 | Include |

Result:
```
Context: [M01, S01, M04, S02, M10, S03, M11]  (7 messages)
```

---

## Summary of Context Growth

| Cycle | Messages | Count | Growth |
|-------|----------|-------|--------|
| 0 | M01, S01, M04 | 3 | baseline |
| 1 | M01, S01, M04, S02, M10 | 5 | +2 |
| 2 | M01, S01, M04, S02, M10, S03, M11 | 7 | +4 |

**Growth rate: +2 messages per cycle**
- +1 new summary message (S01, S02, S03...)
- +1 new assistant response (M10, M11...)

**M02 and M03 are correctly pruned every cycle.** The leak is not from M02/M03 reappearing — it's from **summary accumulation**.

---

## DCP's Blind Spot: Ghost Summaries

### Two Views of Context

At any point in time, there are **two different views** of the message context:

| View | What it contains | Who sees it |
|------|-----------------|-------------|
| **Pre-DCP** (messages sent to LLM) | Full message array including all old summaries | The LLM receives this |
| **Post-DCP** (context after pruning) | Message array after `filterCompressedRanges` removes compressed messages | DCP's tracked state |

DCP only tracks the **post-DCP** view. It has no knowledge of messages that exist in the pre-DCP view but are not associated with any active compression block.

### Ghost Summaries

A **ghost summary** is a synthetic summary message that exists in the message stream but has no corresponding DCP block tracking it. From DCP's perspective, ghost summaries are indistinguishable from regular user messages — they are never pruned.

**How ghost summaries are created:**

1. Cycle N: DCP creates block B_N, injects summary S_N, registers it in `activeByAnchorMessageId`
2. Compaction (or new cycle): DCP state is wiped / new block B_{N+1} is created
3. S_N remains in the message array, but `blocksById` no longer contains B_N
4. S_N is now a ghost — DCP cannot see it, cannot track it, cannot prune it

### The Growing Gap

Without compaction (just repeated compress cycles), the same mechanism applies. Each new block overwrites `activeByAnchorMessageId[anchor]` with a new blockId, orphaning the previous block. The previous block's summary becomes a ghost.

| Cycle | Pre-DCP (sent to LLM) | Post-DCP (after pruning) | Ghost Summaries | DCP's View |
|-------|----------------------|-------------------------|-----------------|------------|
| 0 | [M01, M02, M03, M04] | [M01, S01, M04] | 0 | [M01, S01, M04] |
| 1 | [M01, S01, M04, M02, M03, M10] | [M01, S01, M04, S02, M10] | 1 (S01) | [M01, S01, M04, S02, M10] |
| 2 | [M01, S01, M04, S02, M10, M02, M03, M11] | [M01, S01, M04, S02, M10, S03, M11] | 2 (S01, S02) | [M01, S01, M04, S02, M10, S03, M11] |

**The gap between pre-DCP and post-DCP is the ghost summaries.** DCP prunes M02/M03 correctly in every cycle, but the ghost summaries accumulate in the pre-DCP view and are sent to the LLM.

### Consequence: The LLM Always Sees More Than DCP Tracks

```
LLM context size = DCP-tracked context size + ghost summary count
```

This means:
- DCP's token budget calculations are always **underestimated** — it doesn't account for ghost summaries
- The LLM receives context that DCP believes has been pruned, but actually contains untracked messages
- Over many cycles, the LLM context grows unboundedly while DCP's internal state remains small and bounded

### Why DCP Can't Fix Its Own History

`filterCompressedRanges` (prune.ts:159-233) only has two pruning mechanisms:
1. **Inject summary at anchor** — creates a new message, never removes old ones
2. **Skip messages with `activeBlockIds.length > 0`** — only prunes messages tracked by active blocks

There is no mechanism to:
- Identify which summary messages belong to which blocks
- Remove summaries when their blocks are deactivated or overwritten
- Track summary messages as a first-class entity

Ghost summaries are a structural blind spot: DCP creates them but has no way to recognize or remove them.

---

## Root Cause Analysis

### Why Summaries Accumulate

The bug is a **state persistence gap** caused by `resetOnCompaction`:

1. **Cycle N**: DCP creates block B_N, injects summary S_N, prunes M02/M03
2. **Compaction**: `resetOnCompaction()` destroys block B_N and all DCP state
3. **Cycle N+1**: DCP has no knowledge of S_N. Creates fresh block B_{N+1}, injects new summary S_{N+1}
4. **S_N remains in the message stream forever** — there is no cleanup mechanism

### Why M02/M03 Don't Leak (Counter to Initial Hypothesis)

The initial test explanation stated that "M02, M03 leak back each cycle." However, the actual test output shows:

```
Cycle 0: M01, S01, M04          ← M02, M03 pruned ✓
Cycle 1: M01, S01, M04, S02, M10 ← M02, M03 pruned ✓
Cycle 2: M01, S01, M04, S02, M10, S03, M11 ← M02, M03 pruned ✓
```

M02 and M03 are **correctly pruned** in every cycle because:
- Each cycle creates a fresh block with the same `messageIds: ["M02", "M03"]`
- `syncCompressionBlocks` activates the block (M04 is in stream)
- `filterCompressedRanges` prunes messages with `activeBlockIds.length > 0`

The actual leak is **summary messages**, not compressed messages.

### The Two-Part Bug

**Bug 1: Summary accumulation (demonstrated by test)**
- `resetOnCompaction` wipes DCP state
- Old summaries have no corresponding DCP block to track them
- No cleanup mechanism removes old summaries from the stream

**Bug 2: Missing compressMessageId (theoretical, not fully demonstrated by current test)**
- If `compressMessageId` is NOT in the stream (e.g., M04 was compacted away)
- `syncCompressionBlocks` deactivates the block (line 45-50 in sync.ts)
- `filterCompressedRanges` sees `activeBlockIds.length === 0` → does NOT prune
- M02, M03 would leak back into the stream

Bug 2 is NOT demonstrated by the current test because M04 survives in the stream across all cycles. The test only demonstrates Bug 1.

---

## Validation Against Test Output

### Actual Test Output
```
Cycle 0 after compress: Context(3 msgs, 56 tokens): M01, msg_dcp_summary_*, M04
Cycle 1 after compress: Context(5 msgs, 89 tokens): M01, msg_dcp_summary_*, M04, msg_dcp_summary_*, M10
Cycle 2 after compress: Context(7 msgs, 122 tokens): M01, msg_dcp_summary_*, M04, msg_dcp_summary_*, M10, msg_dcp_summary_*, M11
```

### Expected (Correct) Output
```
Cycle 0 after compress: Context(3 msgs): M01, S01, M04
Cycle 1 after compress: Context(3 msgs): M01, S01, M10        ← S01 reused, no new summary
Cycle 2 after compress: Context(3 msgs): M01, S01, M11        ← S01 reused, no new summary
```

### Assertion Failure
```
assert.ok(contextSizes[2] <= contextSizes[0] + 2)
→ assert.ok(7 <= 5)  ← FAILS
```

The test expects context to stay bounded (7 <= 5 is false). The actual growth (7 messages at cycle 2 vs 3 at cycle 0) confirms the bug.

---

## Why This Matters

In a real Opencode session:
1. DCP compresses assistant messages to save context
2. Opencode periodically compacts the session (creates summary messages)
3. `resetOnCompaction` wipes DCP state, turning active summaries into ghosts
4. Each subsequent compress cycle creates a new summary, adding another ghost
5. Over many cycles, the LLM context grows **unboundedly** — the opposite of what compression is supposed to achieve

The system creates a feedback loop where the context pruning mechanism itself becomes the primary source of context bloat. DCP's internal state remains small and bounded (it only tracks the current block), but the LLM receives an ever-growing stream of untracked ghost summaries that DCP cannot see, cannot account for, and cannot prune.

---

## Code References

| Component | File | Key Lines |
|-----------|------|-----------|
| Block validation (deactivation) | `lib/messages/sync.ts` | 40-51 |
| Active state propagation | `lib/messages/sync.ts` | 93-100 |
| Summary injection | `lib/messages/prune.ts` | 177-218 |
| Message pruning | `lib/messages/prune.ts` | 221-224 |
| State wipe | `lib/state/utils.ts` | 331-345 |
| Block creation (test) | `tests/dcp-context-leak.test.ts` | 53-85 |
