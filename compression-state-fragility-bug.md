# Context window leaks — compressed messages reappear after /compact, causing unbounded growth

## Symptom

After running `/compact` or opencode's native compaction, previously compressed messages leak back into the LLM context. The context window grows unbounded because DCP's compression state is lost.

## What I think is happening

Three related issues, possibly the same root cause:

1. **Compaction wipes DCP state** — `resetOnCompaction()` in `lib/state/utils.ts` clears all compression blocks and mappings. After compaction, nothing stays pruned.

2. **Block deactivation when compressMessageId is missing** — `syncCompressionBlocks()` checks if the assistant message containing the compress tool call still exists. If opencode removed it, the whole block deactivates and messages stop being pruned.

3. **No summary injection when anchor is pruned** — If a compression block's anchor message was pruned by another block, `activeByAnchorMessageId` never gets populated and no summary is injected. Messages disappear without explanation.

## Evidence

- `lib/state/utils.ts:331-345` — `resetOnCompaction()` calls `createPruneMessagesState()` which wipes everything
- `lib/messages/sync.ts:40-50` — Block is deactivated if `compressMessageId` not in current message stream
- `lib/messages/sync.ts:88-90` — Anchor mapping only created if anchor message exists

## Tests

Branch `dcp-sync-prune-bug-tests` has tests that assert correct behavior and currently fail:
- https://github.com/andrewkgabler/opencode-dynamic-context-pruning/tree/dcp-sync-prune-bug-tests

## Questions

- Should DCP state survive opencode compaction?
- Is `compressMessageId` the right check for block liveness, or should we check if compressed messages are still present?
- Should anchor fallback be added when the anchor message was pruned by another block?

## Related

- Issue #457 — similar class of bug with /fork
