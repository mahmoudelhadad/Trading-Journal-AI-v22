# Repository Agent Instructions

These rules are durable, repository-wide defaults. The active task prompt defines the
current scope and authorization. More specific nested instructions, if later added,
govern their subtree; higher-level system instructions always retain precedence.

## Authority and scope

- Actual repository bytes and tests are the primary implementation authority.
- The active task prompt defines the contract, allowed files, stop conditions, and
  authorized mutations for that task.
- `docs/PROJECT_PLAYBOOK.md.txt` defines the durable workflow and risk tiers.
- `docs/CURRENT_PHASE.md.txt` identifies active phase context; approved RFCs/specs define
  frozen phase scope; `docs/ARCHITECTURE_DECISIONS.md.txt` records durable architecture.
- Inspect relevant repository evidence before acting. Never reconstruct current state
  from old chat history when repository evidence is available.
- If code, tests, and durable documentation materially disagree, report the conflict;
  do not silently choose or invent an architecture.
- Preserve released behavior unless the active task explicitly authorizes a change.
- Do not begin the next phase or checkpoint automatically.

## Simplicity first

- Make the smallest change that satisfies the active contract.
- Do not perform unrelated refactors, speculative generalization, framework creation,
  cleanup outside scope, or rewrites of working features.
- Preserve backward compatibility unless the active contract explicitly supersedes it.
- Do not change architecture, formulas, persistence, dependencies, or file boundaries
  without explicit authorization.
- If the task requires a materially unauthorized path or semantic expansion, stop and
  report before editing.
- Follow the Playbook's LOW / MEDIUM / HIGH risk model and approval gates. A risk tier
  may be raised when evidence requires it, never silently lowered.

## Working-tree and Git safety

- Inspect `git status` before mutation. Treat pre-existing changes as user-owned and
  never overwrite or discard them.
- A read-only, audit, or review task means zero file mutation.
- Never reset, restore, checkout, clean, stash, or otherwise discard working-tree
  changes unless the active prompt explicitly authorizes the exact action.
- Never stage or commit unless explicitly authorized.
- Never amend, rebase, merge, or otherwise rewrite history unless explicitly authorized.
- Never push, create a pull request, tag, deploy, or version-bump unless explicitly
  authorized.
- When staging is authorized, use explicit pathspecs. For a frozen manifest or strict
  checkpoint, do not use broad commands such as `git add .` or `git add -A`.

## Implementation and verification

- Prefer targeted affected tests first during implementation.
- Tests must be deterministic: do not use real sleeps or weaken assertions merely to
  obtain green results.
- Characterization tests prove existing behavior; do not use them to invent contracts.
- When required, derive expected values independently and preserve red-green or mutation
  evidence.
- The repository commands are:
  - `npm run typecheck` — TypeScript (`tsc --noEmit`)
  - `npm run lint` — ESLint over `src`
  - `npm run test` — full Vitest run
  - `npm run verify` — typecheck, lint, then full tests
  - `npm run build` — production Vite build
- At product-code checkpoint closure, run `npm run verify`, `npm run build`, and
  `git diff --check`, unless the frozen task requires stronger verification.
- For documentation- or instruction-only changes, use proportionate checks and do not
  rerun functional suites unless repository policy or the active task requires them.
- High-risk persistence or execution work requires stronger characterization,
  migration/rollback, and red-green or mutation proof when required by the active task.
- Automated verification and runtime/manual acceptance are separate gates. Never present
  one as proof of the other.

## Review discipline

- Separate implementation from a final read-only review when the active task requests it.
- A material finding blocks the gate. Never claim PASS while one remains.
- If the task says to stop on material review findings, do not repair them during that
  review stage.
- Do not overclaim isolation or coverage. When relevant, distinguish `isolated`,
  `structurally coupled`, `derived guarantee`, and `deferred`.
- Review delegated or prior evidence proportionally against the repository when it gates
  scope, mutation, Git closure, deployment, or release state.

## Time architecture

- Canonical timestamps are UTC instants.
- The default display timezone is `America/New_York`; display timezone may be
  user-selectable.
- Trading and session analytics remain anchored to `America/New_York`.
- Replay time is UTC internally; chart labels use the selected display timezone.
- Apply IANA timezone rules for DST. Never encode fixed UTC offsets as timezone logic.

## Market-data and Replay authority

- Canonical Replay historical authority is 1-minute market data; higher timeframes are
  derived from it.
- No-lookahead is mandatory.
- Historical execution and conditional-order decisions use canonical durable market-data
  authority, never visual chart state.
- Display timeframe must not redefine execution truth.
- Cursor-gated display authority and full-history mutation authority are distinct.

## Execution and persistence

- Replay execution history is append-only and event-sourced.
- Durable execution and order semantics belong in domain and repository layers, not UI.
- UI must not construct canonical fills, events, or identities owned by domain/repository
  authority.
- Cross-tab mutations must converge from fresh durable truth.
- Never use revision-only retry when semantic reclassification is required.
- Stable command identity must not silently retarget another durable object.
- Do not perform rewrite-on-read migrations unless explicitly designed and approved.
- Persistence migrations preserve compatible legacy reads where required.
- Older or stale writers must fail closed when they cannot understand a newer writable
  schema.
- Avoid multiple durable authorities for the same semantic fact.
- Verified writes and readback must preserve repository durability semantics.

## Broker integration policy

- Broker and platform integrations are read-only import/sync for journaling and analytics.
- They must never execute or route orders, or place trades from the website.
- This applies to NinjaTrader, cTrader, MetaTrader, TradingView, and future providers
  unless a later explicit architecture decision supersedes it.

## Manual acceptance and reporting

- When browser/UI acceptance is requested, proceed one scenario or step at a time and
  never claim an unperformed check.
- Do not paste full passing logs or entire diffs unless explicitly asked.
- Report concise command outcomes and counts. For failures, include only material errors,
  failed test names, and useful `file:line` references.
- Avoid repeating architecture already recorded here or restating the full task prompt.
- Prefer compact gate reports: identity, changed paths, verification, material findings,
  Git state, and decision.
