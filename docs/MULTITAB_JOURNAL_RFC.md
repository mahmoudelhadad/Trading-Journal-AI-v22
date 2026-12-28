# Multi-tab journal synchronization

HIGH. Local implementation and isolated testing only, baseline a1f08d7. Extends AD-029 with fresh checked reads of the same active v2 generation. Production reported 8 local dirty trades and 0 uploads until an older leader reloaded. The leader's expected bytes rejected even reads. A stopped follower can also retain an outstanding election callback.

## Frozen manifest
- docs/MULTITAB_JOURNAL_RFC.md
- src/services/journalStorage.ts
- src/services/journalStorage.test.ts
- src/services/journalSync.test.ts
- src/services/localDatabase.ts
- src/contexts/UserStorageContext.tsx
- src/contexts/UserStorageContext.test.tsx
- src/hooks/useTrades.ts
- src/hooks/useLists.ts
- src/pages/Raw.tsx
- src/components/trade/TradeListEditor.tsx
- src/sync/localStores.ts
- src/sync/crossTabCoordinator.ts

## Boundaries
Same-origin tabs, same verified owner and source only. Storage events invalidate views; read current durable bytes, never trust event payloads. Reconcile visible state on return. Retain leader election, dirty notifications and periodic fallback. Never echo acknowledgements as user edits. Only UI writes with an explicit baseline may reconcile disjoint changes by stable identity under the journal lock. Whole replacements still fail on stale bytes. Preserve independent additions, tombstones and metadata. Reject identity collisions, stale edits and invalid generations with recovery rather than overwriting. An acknowledgement for an older upload cannot declare a newer local edit synced. A retired election waiter must yield.

No schema, dependencies, credentials, Supabase policies, cloud transport, formulas, Replay, import mappings, legacy keys, account/settings storage, backup format or release changes. No migration. To roll back close other tabs, back up, deploy previous client and reopen the same v2 record. Earlier client requires a single tab. Local quota, offline devices, browser suspension or closure before a write finishes, storage clearing and unrelated devices are outside guarantees.

## Acceptance
Characterize failure before change. Test independent tab handles over shared storage with actual scheduler and isolated transport, new leader handoff, delayed acknowledgements, competing writers, same-row conflicts, tombstones, owner isolation, missed events, quotas and recovery. Verify typecheck, lint, full suite, build, diff checks and localhost runtime. Production acceptance deferred until authorized.

Browser testing reproduced stale localStorage visibility immediately after a Web Lock handoff. An ephemeral Web Lock name now carries the latest snapshot checksum until replaced or the writer closes. Only superseded checksum markers are retired under the journal lock. Persistent bytes are unchanged. Older clients do not participate in this check. Close old tabs before using the update.
