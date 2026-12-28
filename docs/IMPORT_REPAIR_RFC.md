# Generic CSV and Excel import repair

MEDIUM, local only. Baseline d127168. Reproduced 8/8 legacy and 75/75 current export rows rejected for missing active account. Broker and account type are distinct from the destination account.

## Frozen scope
- docs/IMPORT_REPAIR_RFC.md
- src/services/importService.ts
- src/services/importService.test.ts
- src/components/import/ImportWizard.tsx
- src/components/import/ImportWizard.test.tsx

## Contract
Read first worksheet or generic delimited text. Preserve exact active account resolution, explicit ID priority, no silent retargeting of unknown IDs. Provide manual mapping per source, reset on file change. Preserve legacy Setup, Type, Broker, Account semantics and current journal input columns. Derive analytics and market from validated inputs. Do not infer a destination from the filename. Reject malformed rows with actionable reasons. Preview and submit the same valid candidates. Flag likely duplicates within account and batch with opt-out, never submit zero trades. Preserve NinjaTrader parsing and provenance, validation, hooks, storage and sync architecture. No new dependency.

## Acceptance and rollback
1. Exercise legacy rejection and manual mapping using the supplied file in isolation.
2. Verify current export, generated CSV and Excel files, mixed accounts, duplicates and errors.
3. Check file replacement, preview and submission with no live writes. Run verify, build and diff checks.
Local only. Defer production smoke until deployment authorization. Rollback before release by removing only this patch. No migration.
