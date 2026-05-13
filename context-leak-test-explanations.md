# DCP Context Leak Test Explanations

## Test File: tests/dcp-context-leak.test.ts

2 tests demonstrating context growth bugs across multiple cycles.

---

## Test 1: Theory 1 — Multiple DCP compress calls

**Bug:** When compressMessageId is missing from stream, block deactivates and compressed messages leak back.

### Cycle 0

```
1: M01(user): "Investigate the issue" Context(M01)
  1.1: M02(assistant): "I mapped the code path" Context(M01, M02)
  1.2: M03(assistant): "I also ran a task tool" + task output Context(M01, M02, M03)
  1.3: M04(assistant): "Final conclusion" Context(M01, M02, M03, M04)
2: Compress M02+M03 (anchor=M02, compressMessageId=M04)
  2.1: M02 and M03 are marked for compression — anchor=M02 is where the summary will be injected, compressMessageId=M04 is the assistant message that contains the compress tool call
  2.2: syncCompressionBlocks registers M02 and M03 in byMessageId with their block ID, sets activeBlockIds to include this block Context(M01, M02, M03, M04)
  2.3: filterCompressedRanges iterates messages, skips M02 and M03 because their activeBlockIds > 0, injects a synthetic summary message at the anchor position M02 Context(M01, S01(summary), M04)
  2.4: S01(user): "Compressed M02+M03" Context(M01, S01, M04)
3: M02, M03 reappear (LLM regenerates them)
4: M10(assistant): "New response 0" Context(M01, S01, M04, M02, M03, M10)
```

### Cycle 1

```
5: Compress M02+M03 (anchor=M02, compressMessageId=M_MISSING — missing!)
  5.1: M02 and M03 are marked for compression — anchor=M02 is where the summary will be injected, compressMessageId=M_MISSING is NOT in the stream
  5.2: syncCompressionBlocks sees M_MISSING not in stream → block deactivates → activeBlockIds cleared Context(M01, S01, M04, M02, M03, M10)
  5.3: filterCompressedRanges runs → M02 and M03 have empty activeBlockIds → NOT pruned Context(M01, S01, M04, M02, M03, M10)
  5.4: S02(user): "Compressed M02+M03" Context(M01, S01, M04, S02, M10)
6: M02, M03 reappear again
7: M11(assistant): "New response 1" Context(M01, S01, M04, S02, M10, M02, M03, M11)
```

### Cycle 2

```
8: Compress M02+M03 (anchor=M02, compressMessageId=M_MISSING — still missing!)
  8.1: M02 and M03 are marked for compression — anchor=M02 is where the summary will be injected, compressMessageId=M_MISSING is NOT in the stream
  8.2: syncCompressionBlocks sees M_MISSING not in stream → block deactivates → activeBlockIds cleared Context(M01, S01, M04, S02, M10, M02, M03, M11)
  8.3: filterCompressedRanges runs → M02 and M03 have empty activeBlockIds → NOT pruned Context(M01, S01, M04, S02, M10, M02, M03, M11)
  8.4: S03(user): "Compressed M02+M03" Context(M01, S01, M04, S02, M10, S03, M11)
```

### Result

```
Cycle 0: 3 messages (M01, S01, M04)
Cycle 1: 5 messages (M01, S01, M04, S02, M10)
Cycle 2: 7 messages (M01, S01, M04, S02, M10, S03, M11)
Growth: +2 messages per cycle (M02, M03 leak + new summary injected)

Expected: Context stays at 3 messages
Actual: Context grows to 7 messages
FAIL — M02, M03 leak back each cycle when compressMessageId is missing
```

---

## Test 2: Theory 2 — Compact + compress cycles

**Bug:** Compaction wipes DCP state, so next compress can't prune accumulated messages.

### Cycle 0

```
1: M01(user): "Investigate the issue" Context(M01)
  1.1: M02(assistant): "I mapped the code path" Context(M01, M02)
  1.2: M03(assistant): "I also ran a task tool" + task output Context(M01, M02, M03)
  1.3: M04(assistant): "Final conclusion" Context(M01, M02, M03, M04)
2: Compress M02+M03 (anchor=M02, compressMessageId=M04)
  2.1: M02 and M03 are marked for compression — anchor=M02 is where the summary will be injected, compressMessageId=M04 is the assistant message that contains the compress tool call
  2.2: syncCompressionBlocks registers M02 and M03 in byMessageId with their block ID, sets activeBlockIds to include this block Context(M01, M02, M03, M04)
  2.3: filterCompressedRanges iterates messages, skips M02 and M03 because their activeBlockIds > 0, injects a synthetic summary message at the anchor position M02 Context(M01, S01(summary), M04)
  2.4: S01(user): "Compressed M02+M03" Context(M01, S01, M04)
3: resetOnCompaction() wipes all DCP state (blocksById, byMessageId, activeBlockIds)
4: M02, M03 reappear (LLM regenerates them)
5: M10(assistant): "New response 0" Context(M01, S01, M04, M02, M03, M10)
```

### Cycle 1

```
6: Compress M02+M03 (anchor=M02, compressMessageId=M04)
  6.1: M02 and M03 are marked for compression — anchor=M02 is where the summary will be injected, compressMessageId=M04 is the assistant message that contains the compress tool call
  6.2: syncCompressionBlocks registers M02 and M03 in byMessageId with their block ID, sets activeBlockIds to include this block Context(M01, S01, M04, M02, M03, M10)
  6.3: filterCompressedRanges iterates messages, skips M02 and M03 because their activeBlockIds > 0, injects a synthetic summary message at the anchor position M02 Context(M01, S01, M04, S02, M10)
  6.4: S02(user): "Compressed M02+M03" Context(M01, S01, M04, S02, M10)
7: resetOnCompaction() wipes all DCP state again
8: M02, M03 reappear again
9: M11(assistant): "New response 1" Context(M01, S01, M04, S02, M10, M02, M03, M11)
```

### Cycle 2

```
10: Compress M02+M03 (anchor=M02, compressMessageId=M04)
  10.1: M02 and M03 are marked for compression — anchor=M02 is where the summary will be injected, compressMessageId=M04 is the assistant message that contains the compress tool call
  10.2: syncCompressionBlocks registers M02 and M03 in byMessageId with their block ID, sets activeBlockIds to include this block Context(M01, S01, M04, S02, M10, M02, M03, M11)
  10.3: filterCompressedRanges iterates messages, skips M02 and M03 because their activeBlockIds > 0, injects a synthetic summary message at the anchor position M02 Context(M01, S01, M04, S02, M10, S03, M11)
  10.4: S03(user): "Compressed M02+M03" Context(M01, S01, M04, S02, M10, S03, M11)
```

### Result

```
Cycle 0: 3 messages (M01, S01, M04)
Cycle 1: 5 messages (M01, S01, M04, S02, M10)
Cycle 2: 7 messages (M01, S01, M04, S02, M10, S03, M11)
Growth: +2 messages per cycle (M02, M03 leak + new summary injected)

Expected: Context stays at 3 messages
Actual: Context grows to 7 messages
FAIL — M02, M03 leak back each cycle when compaction wipes state
```

---

## How Opencode Compaction Works

1. Opencode creates a summary message (assistant role, `summary: true`)
2. `findLastCompactionTimestamp()` finds this summary message's timestamp
3. `isMessageCompacted()` returns true for any message with `time.created < lastCompaction`
4. Opencode's `filterCompactedEffect()` removes compacted messages from the stream
5. DCP's `resetOnCompaction()` wipes ALL DCP state (blocks, byMessageId, activeBlockIds, etc.)
6. After compaction, DCP has no knowledge of what was previously compressed
