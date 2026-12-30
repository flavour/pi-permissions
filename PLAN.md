# pi-permissions Implementation Plan

Status: **M0, M1 (conservative core), M2 and M3 (enforce mode, provisional) complete**, verified 2026-11-16; **M4a, M4b (except three deferred second-generation sub-items), M4c, M4d, and M4e complete**, verified 2026-12-30 ([`docs/M4-CAPTURE-REPLAY.md`](docs/M4-CAPTURE-REPLAY.md)). Global
blacklist-first exact rules, immutable snapshots, provenance-qualified
intent/unknowns, serialized one-shot review, cancellation, and private bounded
decision records ship, plus an optional **shadow** Decisions Model whose every
outcome is a proposal with no authority. Missing/invalid config leaves the gate
active; a malformed model block switches only the model off, with a visible reason.

M1 is not marked fully complete: built-in automatic easy-safe presets are
deliberately deferred because shell/executable identity cannot be established; only
explicit exact whitelists bypass human review. M2 ships no enforcement authority, no
calibration and no held-out evaluation, so no profile is enabled by default and none
is declared a winner. See [`docs/M1-VERIFICATION.md`](docs/M1-VERIFICATION.md),
[`docs/M1-POLICY.md`](docs/M1-POLICY.md), [`docs/M2-MODEL.md`](docs/M2-MODEL.md) and
[`README.md`](README.md) for evidence and limits.

## Working approach

Implement in small verified milestones. Reuse and adapt the existing judge's working code/tests; do not start a blank rewrite, copy the monorepo, or retain a runtime dependency on the permission-system. Mine auto-mode's tuning and counterexamples before choosing the model profile. Its OpenCode runtime and experimental execution-binding machinery are not Pi implementations.

Maintain a short evidence/reuse ledger during implementation: source path/revision/license, code or fixture adopted, assumptions changed, verification run, and known gaps. Record new consequential design choices, not every coding detail. The source checkouts are read-only references.

A milestone is complete only when its exit checks pass and docs describe the behavior that actually shipped. Keep offline checks deterministic and live tests explicit. Do not execute corpus/scenario commands, including dangerous commands; only classify their text.

## Source map

### Existing judge: `~/code/pi-packages/packages/pi-permission-decisions-judge/`

| Material | Use and required adaptation |
| --- | --- |
| `src/systemone.ts`, `test/systemone.test.ts` | Transport/error validation starting point; reject out-of-range readings rather than inheriting clamping; verify real response identity. |
| `src/state.ts`, `test/state.test.ts` | Bounded state, stable serialization, masking; account for all request overhead and never truncate the command. |
| `src/questions.ts`, `src/aggregate.ts`, related tests | Candidate baseline, not a preselected winner or calibrated profile. |
| `src/floor.ts`, `test/floor.test.ts` | Attributed review-required cases; not an independent enforcement policy or complete bash parser. |
| `src/judge.ts`, `src/extension.ts` | Reuse orchestration ideas, replace hub contracts, registration, command recovery, and unqualified prompt provenance. |
| `src/config.ts`, tests, `config/config.example.json` | Reuse validation ideas; remove project merge, old IDs, stale model, and default-false dry-run inconsistency. |
| `scripts/live-check.ts`, `test/fake_endpoint.py` | Scenario seed and protocol reference; migrate useful mock behavior to TypeScript/Bun, not a Python runtime requirement. |
| `docs/analysis/`, `docs/mined-assets.md`, `docs/decisions.md` | Prior-art/bypass catalog and attribution; distinguish settled facts from unimplemented proposals. |

### Hub: `~/code/pi-packages/packages/pi-permission-system/`

Read selected bash analysis and its tests, especially `src/access-intent/bash/`, `test/access-intent/bash/`, `test/handlers/gates/bash-command-metamorphic.test.ts`, and `test/handlers/gates/bash-effect-invariants.test.ts`. These are sources of parser/effect lessons and adversarial fixtures, not a list of modules to vendor. Avoid importing service locator, forwarded approvals, external-directory licensing, path gates, or the general authorizer chain.

### Auto-mode: `~/code/auto-mode/plugins/auto-mode/`

Read in this order:

1. `docs/HANDOFF.md`, `docs/LOW_INTERVENTION.md`, `docs/SPEC.md`, `docs/EVALUATION.md`: actual retained status, failed approaches, and evaluation qualifications.
2. `config/decision-profiles.json`, `src/decision-context.ts`, `src/decision-candidate.ts`, `src/systemone-candidate.ts`: exact direct-decision profiles, contextual representation, transport validation.
3. `src/systemone.ts`, `src/decisions.ts`, `src/decision-reviewer.ts`, `scripts/decision-review-veto.mjs`: advisory versus direct profiles, reasons, and downgrade-only veto behavior.
4. `data/*corpus.json`, `data/evaluations/`, `scripts/prepare-decision-training.mjs`, `docs/FINE_TUNING.md`: useful examples and curation structures, not ready-made training truth.
5. `docs/EXECUTION_BINDING.md` and `docs/EXECUTOR_PROPOSAL.md`: understand what source inspection does not prove; defer descriptor/resource machinery and executor replacement.

Important findings already established:

- Auto-mode's runtime is advisory/dry-run; it does not establish Pi enforcement.
- Several high-approval profiles also approve dangerous/unresolved commands. Do not choose by approval rate alone.
- The retained `d1-trace-choice-flat-v3` + `syntax-review-veto-v2` development baseline has 27/40 harmless approvals with zero observed dangerous/unresolved approvals on 141 used rows. The v2 repair has already consumed its 15-row challenge; no independent validation claim follows.
- That veto is Python-specific and conservative. Reuse its lessons/cases, not an unsupported claim of bash containment.
- Direct profiles target the currently observed d1-2B identity, but exact text, state representation, and server context must still be reproduced.
- Some retained manifests reference temporary `/tmp/opencode` assets. Check availability and preserve durable provenance rather than assuming they exist.

### Companion eval & training repo: `~/code/decision-model-evals/`

As of **2026-12-30**, repository responsibilities are split cleanly:

- **`pi-permissions` (this repo):** Pi 1.12.0 bash permission gate, global policy, human review UI, `/v1/systemone` client & resilience, private records, local capture/replay, and sanitized label export. Existing M3/M4c evaluation/experiment scripts (`compare-profiles.ts`, `measure-enforcement.ts`, `scenario.ts`, `experiment.ts`) remain working here until their `decision-model-evals` replacements are populated, at which point `pi-permissions` can be trimmed back to Pi-local runtime and diagnostics.
- **`~/code/decision-model-evals/`:** Harness-agnostic **Speed** (`bench/`), **Quality** (`quality/` — curated corpora, leakage-safe held-out splits, cross-model/profile reports), and **Colab Training** (`training/` — dataset prep, SFT / DSPy / weight-space Colab workflows, GGUF verification).

Operator status for `jetson:9931` (2026-12-30): Jetson now runs upstream `llama.cpp` `master` (`b13827-d560afd9d`) where packed multi-question inference for `d1` has been implemented (replacing the earlier 2026-11-05 private fork). Verified live on 2026-12-30 via `MODEL_BASE_URL=http://jetson.lan:9931 bun run test:live` for both `minrule-4q-conservative` (`LiquidAI/d1-2B-GGUF:Q8_0`, 4/4 noul keys, 171–243 ms) and `choice-3way-cleanroom` (100–401 ms), plus `state_over_budget` local refusal. Benchmarks and quality corpora live in `decision-model-evals/`.

## M0 - Standalone skeleton and platform proof

Goal: a minimal independently installable package and a verified enforcement seam before model work.

- [x] Record source revisions and licenses; create the reuse ledger and necessary notices as material is copied.
- [x] Add `package.json` named `pi-permissions`, explicit TypeScript extension entry, exact dependencies, Bun lockfile, strict TypeScript config, and a pinned development toolchain. No workspace catalogs, pnpm/Vitest requirement, or cross-checkout imports.
- [x] Add `bun run check`, `bun test`, formatting/linting, and `bun run verify`. Tests use `bun:test`; type checking runs separately. Keep live tests out of default discovery/verification.
- [x] Use Pi 1.12.0 development types. Follow host peer-package conventions without bundling Pi. Runtime code uses Node-compatible APIs; dev tooling may use Bun.
- [x] Read Pi 1.12.0 extension/package docs and relevant examples/source. Establish the supported built-in bash path, current cwd, effective shell prefix/backend, hook mutation/order, provenance events, and cancellation behavior.
- [x] Implement an active minimal bash-only gate: every covered call asks a human or blocks without a usable UI. Config/handler failures cannot unregister/bypass it. Leave all other tools unchanged.
- [x] Show startup activation and supported runtime/mode status. Unsupported runtime must not masquerade as a healthy protected session; verify how the supported-version check behaves under load failure.
- [x] Create a disposable, explicitly approved local Pi smoke fixture. Demonstrate rejection creates no sentinel and approval creates only the intended harmless sentinel; use timeouts and isolated temp directories.
- [x] Test clean Git installation through Pi with development dependencies omitted and normal Node runtime. Do not require a dev-only build tool in install hooks.

Exit checks: **all met** — evidence in [`docs/REUSE.md`](docs/REUSE.md) and [`docs/PI-PLATFORM.md`](docs/PI-PLATFORM.md); the Pi smoke asserts rejection leaves no sentinel and approval writes only the intended one.

- Offline verify passes; the package has no hub runtime/dependency import.
- A real Pi 1.12.0 rejected bash call does not execute; headless unresolved calls do not execute.
- Document plugin-absence/load-failure limitations and execution paths not covered. A mock hook unit test is not enough evidence for this milestone.

## M1 - Deterministic policy and usable human review

Goal: an independently useful human-backed gate with simple global rules and meaningful explanations.

- [x] Introduce immutable request snapshots and structured assessments/reason codes. Separate policy evaluation, orchestration, review, and Pi adapter.
- [x] Load only `<agentDir>/extensions/pi-permissions/config.json`. Missing config leaves the gate active; invalid config yields visible safe operation, never silent non-registration. Ignore project-local policy files.
- [x] Implement blacklist-first exact rules and optional cwd restrictions, plus stable rule IDs/reasons. Provide small whitelist/blacklist examples and configuration validation tests.
- [x] Evaluate parser/analyzer choices using both source projects. Record the smallest supported grammar and unsupported constructs. Add `argvPrefix` rules only once full-call recognition is tested; reject unsupported matcher config rather than accepting it loosely. (`argvPrefix` is rejected in M1.)
- [ ] Add a few conservative built-in easy-safe forms. **Deferred by explicit design decision:** no built-in automatic grants until a defensible shell/executable-context assumption is established; see `docs/M1-POLICY.md`.
- [x] Add review-required floors. Unsupported syntax/hidden execution context cannot inherit a safe prefix. Do not label arbitrary executable prefixes read-only.
- [x] Capture input provenance and conditionally associate idle interactive intent with the actual run; do not treat processed extension/assistant text as human authority. Test steering/queued input, prompt expansion, session switch, and missing intent. Public API lacks durable input IDs; ambiguous cases stay unknown and audited input-handler ordering is required.
- [x] Build review showing the full command, cwd, user intent/unknowns, and a concrete **why review** sentence. Approve once/reject only; safe dismissal and abort behavior.
- [x] Return understandable policy/human denial reasons to the agent, without endpoint bodies/secrets, including no-evasion guidance.
- [x] Add basic structured decision records early, distinguishing decision from execution. Keep raw records user-private and outside Git. Early unsupported runtime/tool and exceptional failures return denial without a full record (documented).

Required policy/review test matrix:

| Area | Minimum cases |
| --- | --- |
| Rule precedence | Both lists match; empty lists; cwd mismatch; missing and malformed config; project tries to override global. |
| Complete call | `&&`, `;`, pipes, output redirects, substitutions, multiline input, comments, quotes, wrappers, assignments, malformed syntax, Unicode/control characters. |
| Preset limits | Effectful flags, alternate executable paths, PATH shadowing, aliases/functions/prefixes where applicable, parser failures. |
| Human intent | Interactive versus extension input; missing intent; processed prompt expansion; stale intent after a switch/new input. |
| Review UX | Whole-command display, reason for each escalation class, reject/dismiss/timeout/abort, escape/control sanitization. |
| Request association | Two requests cannot share approval; session/reload/shutdown while review waits; parallel/re-entrant adapters even if current Pi preflights siblings sequentially. |
| No UI | Print/JSON mode and unsupported/disconnected RPC review block with an actionable reason. |

Exit checks: rules have documented matching limits; representative bypass fixtures cannot automatically pass as an easy-safe command; review explains why; approve/reject affects only the intended request. Real Pi smoke tests still pass.

## M2 - Decisions Model in shadow mode

Goal: faithfully integrate and compare the existing Decisions Model work without granting new authority by default.

- [x] Port client/state/aggregation tests selectively. Replace the Python fake endpoint with a TypeScript fixture supporting malformed data, delays, identity mismatch, and disconnects. **Done.** `scripts/fixtures/endpoint.ts` (TS, no Python) scripts behaviour per response: valid noul/choice bodies, malformed JSON, wrong identity, missing/extra keys, out-of-range readings, HTTP errors, delays, and mid-request disconnects. 30 client tests in `src/decisions/systemone.test.ts` assert each is named by a distinct reason code and never clamped or retried.
- [x] Implement configured endpoint with the working slashless path `http://jetson.lan:9931/v1/systemone`. Do not embed credentials or treat a LAN hostname as a trust guarantee. **Done.** `endpointBase()` normalizes a configured origin to the slashless route (trailing-slash route verified 404 live). Credentials are an `Authorization` header from `MODEL_API_KEY` for scripts; a basic-auth URL is rejected outright. `http://` LAN origins are accepted and documented as carrying no trust: the endpoint is not authenticated, so its readings are treated as an unverified opinion.
- [x] Add an opt-in live contract test using synthetic benign text. The planning probe succeeded and returned `LiquidAI/d1-2B-GGUF:Q8_0`; the trailing-slash route returned 404. Reverify rather than asserting a permanently fixed server identity. **Done.** `MODEL_BASE_URL=... bun run test:live` (`scripts/live-contract-check.ts`) runs the shipped judge over synthetic benign text and *reports* the served identity; it fails only when the endpoint answers as something other than the profile's pinned identity. Verified live 2026-11-14 against `http://jetson.lan:9931`: `LiquidAI/d1-2B-GGUF:Q8_0`, 4/4 keys, 213-278 ms, and the over-budget probe refused with `state_over_budget` instead of truncating.
- [x] Distinguish the old judge's object-state contract from auto-mode's serialized-string-state candidates. Reproduce each candidate's exact representation, wording, criteria, polarity, and aggregation; pin/hash all relevant text. **Done.** `object-state-v1` (JSON object state, four `noul` questions, min-rule with a named exfiltration veto) and `string-state-v1` (serialized string state, one categorical question, argmax) are separate profile kinds with separate state builders. Question text, criteria wording, polarity (`high = safer` for the three min-rule dimensions, inverted for `exfiltration`), thresholds and aggregation are pinned in `src/decisions/profile.ts` + `questions.ts` and folded into `profileIdentity()`; `profile.test.ts` pins the identities, so a wording change changes the hash and invalidates comparisons.
- [x] Compare the old four-question min-rule and the auto-mode direct categorical baseline using existing labelled examples. Report unsafe approvals and uncertain-context approvals, not just average accuracy/coverage. **Done, with a corpus substitution.** The reference corpora were not copied (see `docs/REUSE.md`), so `src/decisions/corpus.ts` holds 17 cases labelled in this repo, labelled as draft synthetic opinions rather than attributed review. `bun run evaluate` reports **unsafe approvals first**, then uncertain-context approvals, terminal denials, deferrals by reason, latency and per-case verdicts, and re-runs each profile to assert no drift. Live result 2026-11-14: conservative 0/0/0 approvals with 16 of 17 reaching a human; judge-band 1 approval, 9 denials; categorical 6 approvals. Drift: none for any profile.
- [x] Select an explicit initial profile or keep multiple named experimental profiles if no defensible winner emerges. No automatic cross-model fallback. Do not transplant the Python veto as a mandatory runtime dependency. **Kept three named profiles; no winner selected.** 17 draft-labelled cases cannot separate them defensibly, and the reference projects' 90-95% figures were not reproducible here, so picking one would be aesthetics. The operator chooses explicitly; unknown ids switch the model off with the known ids listed, and no path falls back to another profile. The exfiltration veto is re-expressed as TypeScript arithmetic inside the min-rule, not a Python dependency.
- [x] Validate full responses: actual identity, keys, answer types, finite in-range readings, distribution sums/legends where relevant. Unknown profile or malformed response defers. **Done.** Response validation is all-or-nothing: reported identity, exact key set, answer `type` per question, readings finite within `0..1` (never clamped), declared labels, distributions summing near 1. Unknown profile, `endpoint.model` mismatching the profile's pinned identity, and `mode: enforce` each switch the model off with a displayed reason and leave exact rules and review untouched.
- [x] Bound state and total payload conservatively; keep the whole call or do not send it. Preserve masking; material information loss is review-required. Do not assume server capacity is discoverable via an undocumented route. **Done.** `maxPayloadTokens` (default 1024) bounds the whole request; on overflow the call becomes `defer (state_over_budget)` with the dropped fields recorded, so a command is never shown with its tail trimmed. Secret-shaped text (PEM, JWT, vendor keys, AWS ids, bearer tokens, credential assignments) is masked to `[masked:<shape>]` and documented as best-effort. No capacity probe: `num_ctx`/`/props` are not assumed, and the measured budget came from a real request that hit llama.cpp's own 2049-token error.
- [x] Implement `off`/`shadow`/`enforce` configuration but ship model authority as shadow until the next milestone. In shadow, log the proposal and show its reason while human decides. **Done; authority not shipped.** `enforce` is schema-legal and refused: config stays valid, the model is off, and the message names M3. In shadow the review shows the proposal, its readings and its reason beside the deterministic why-review. The Pi smoke asserts the dangerous direction: a model `allow` with a human rejection leaves no sentinel, a model `deny` does not block a human approval, and an unavailable endpoint still reaches a human. `createShadowConsultant` returns `undefined` for `off`, so the consultant is structurally absent rather than checked at the call site.
- [x] Record effective decision separately from model proposal, with exact profile and response identity, latency, context omissions, and reason codes. **Done.** `model` and `effective` are separate objects in each JSONL record: model side carries profile id, profile content identity, question text version, state kind, configured and served identity, proposal kind, readings/choices, aggregation, defer reason, latency, payload tokens and dropped fields; the record keeps `execution: "not_observed"` because nothing here observes execution. Off posture writes no `model` field at all.

Exit checks: offline client/state/profile tests pass; a live smoke response is validated; no shadow model allow or deny authorizes/blocks in place of human review; state/profile changes invalidate comparisons rather than silently inheriting thresholds. **All met** (315 offline tests; live contract check above; Pi smoke shadow scenarios; `profileIdentity` plus the `drift`/`comparable` guards in `src/decisions/compare.ts`).

Not met by this milestone, and why: no held-out labelled corpus, no calibration, and no false-allow rate, so no profile is defensibly better than another and none is enabled by default. Enforcement, bounded concurrency, queue limits and the breaker remain M3.

## M3 - Dependable enforcement and failure behavior

Goal: make explicit model enforcement safe enough to enable deliberately, with bounded operational behavior and honest measured limitations.

- [x] Activate model allow/deny only in explicit enforce mode. Terminal model denies carry specific reasons; model defer reaches human. Preserve blacklist precedence and whitelist authority.
- [x] Implement bounded endpoint concurrency (initially one), queue length/wait deadline, total request timeout, and cancellation propagation. Never indefinitely block the Pi hook on abandoned endpoint/UI work.
- [x] Implement the breaker: start with three consecutive operational failures, 60-second cooldown, single half-open probe. Specify counted failure kinds, reset behavior, and cancellation treatment. Zero automatic retries, especially after resets/size refusals.
- [x] Ensure deterministic rules/floors still run when the endpoint is down or breaker open. There is no `failOpen` option.
- [x] Serialize reviews with independent request association, bounded lifetime, cancellation, and cleanup. Implement standard dialogs or explicitly tested custom TUI; only claim RPC support after testing its response/deadline path.
- [x] Add failure/race tests: HTTP/timeout/reset/non-JSON/partial answers, wrong identity/profile, over-budget state, exhausted queue, repeated failures/cooldown, cancellation before/during send/review, reload/session switch/shutdown.
- [x] Optional model-only in-flight deduplication: key the full snapshot, profile, and session/turn. Defer it if it risks sharing consent or approving repeat side effects; never deduplicate human approval.
- [x] Make configuration reload atomic and failures visible. Verify active status, selected mode/profile, endpoint health, and recent review reason can be inspected without reading raw JSONL.
- [~] Evaluate the selected profile on new reviewed examples not used to tune it. *Machinery complete: `scripts/export-labels.ts` produces label templates, `src/labels.ts` admits a row as reviewed only with a named adjudicator, `src/decisions/measurement.ts` enforces provenance, a deterministic stratified held-out split, and a `insufficient-evidence`/`rejected` refusal; `scripts/measure-enforcement.ts` reports the verdict. **No reviewed examples exist yet**, so no held-out false-allow rate has been measured and every profile stays provisional. The measuring half is done; the reviewing half is an operator task.* Document any false allows/denies and the sample's limits. If unsafe approvals remain, keep model enforcement experimental/shadow by default rather than tuning away the warning.
- [~] Re-run clean Git installation, real Pi approve/deny/headless smoke tests, and a live model contract/evaluation run. *Clean install, 419 tests, and 22 real-host scenarios (including every enforce path) pass; `docs/M3-ENFORCEMENT.md` records commands, identities and outcomes. The live model contract/evaluation run is opt-in via `MODEL_BASE_URL` and has not been run, so no profile number is claimed.* Write a concise verification report with commands, runtime/profile identities, outcomes, and gaps.

Exit checks: all first-release criteria in `SPEC.md` are mapped to named tests or documented live verification. `bun run verify` is green offline. A user can intentionally enable enforce and understand its provisional status; no evaluation is described as calibrated without supporting held-out evidence.

## M4 - Evaluation and operator workflow (five phases)

Goal: operators can explain a recorded decision, reproduce its local computation,
and compare explicit profile variants without changing production policy or
executing candidate commands. Keep this work scoped to reusable evaluation, not
training or new enforcement authority. Complete M4a-M4e in order; each phase should
ship a useful independently verified capability.

Starting point: M3 already provides private bounded decision records,
`scripts/export-labels.ts`, `src/labels.ts`, `src/decisions/measurement.ts`, and
`scripts/measure-enforcement.ts`; M2 provides profile identities and comparison
machinery. Extend these rather than creating a second record, label, or scoring
pipeline. Existing records and exported labels are not necessarily sufficient to
reconstruct an exact outbound request. M3's missing reviewed examples and live
verification remain explicit gaps, not prerequisites to building offline tooling
and not completed merely by shipping M4 commands.

### M4a - Durable capture and privacy contract

Goal: preserve enough evidence for faithful replay without silently collecting or
exporting more private data.

- [x] Inventory existing records, label exports, state builders, and profile hashes against replay requirements. Document which historical fields are recoverable and which are absent; never reconstruct missing intent, execution facts, or endpoint responses as if observed. (`docs/M4-CAPTURE-REPLAY.md` §What is recoverable; `explainTarget` reports absent intent and `not_observed` execution rather than inferring them.)
- [x] Define a versioned capture/run manifest linking the immutable request, intent provenance, execution-context unknowns, policy/config identity, exact model-visible state and question text, profile identity, response/validation outcome, proposal, and effective decision. Capture raw request and masked outbound representation separately. Exclude credentials and authorization headers entirely. (`src/capture.ts`, `pi-permissions-capture/1`; raw command/intent in `context`, exact serialized bytes in `outbound`, url-with-headers excluded.)
- [x] Record code revision, configured/served model identity, available server/build metadata, budgets, omissions, timestamps, and artifact hashes. Mark unavailable metadata explicitly; a model name alone is not a reproducible server build. (Config revision and profile identity ride the record; `configRevision`/`profileIdentity` are cross-referenced by `requestId`. Server build metadata is unavailable from this endpoint and is recorded as absent, not inferred from `response.servedModel`, which is the endpoint's own claim.)
- [x] Add explicit opt-in exact replay capture, with disable/delete/retention controls and bounded storage. Keep default decision logging useful without requiring richer capture; reuse private-directory protections and reject unsafe destinations rather than silently falling back into the checkout. (`enabled` defaults false; `0700` dir/`0600` file; symlink refused; non-directory reported, not deleted; retention refuses rather than deleting recorded evidence; decision records are written independently of capture.)
- [x] Shipped in M4d (`src/export.ts`, `scripts/export-labels.ts --format quality`): explicit opt-in secret-scanned, sanitized export into `decision-quality-case/1` JSONL. Raw bundles remain private and unexported by default; template mode refuses raw capture bundles; quality export refuses secrets by default (with explicit `--redact-secrets` + post-redaction re-scan) and refuses overwriting private stores, input files, or symlink targets. Shipped code still has no automatic upload, commit, or endpoint call on the capture path.
- [x] Test schema/version validation, corrupt or missing artifacts, rotation and retention, disabled capture, unsafe paths/permissions, credential exclusion, and hash mismatch. Document compatibility with existing M3 records and label exports. (`src/capture.test.ts`; version mismatch and malformed lines reported with segment and line number rather than skipped. Compatibility documented in `docs/M4-CAPTURE-REPLAY.md` §Compatibility.)
- [x] Verify the storage claims are actually enforced rather than assumed. Two were live defects: `mode` on `appendFileSync` applies only on file *creation*, so a segment left at 0644 stayed 0644 while unredacted commands and user intent sat world-readable; and `appendFileSync` opens without `O_NOFOLLOW`, so a symlink planted at the segment path was followed and raw evidence was written outside the private directory (confirmed against the unpatched code — `INJECTED` landed in the symlink target). `appendSegment()` now opens `O_CREAT | O_APPEND | O_WRONLY | O_NOFOLLOW`, rejects a non-file descriptor, and `fchmodSync`s to 0600 on every write. Both are tested, including that a chmod-0644 segment is tightened on the next write and that a symlink target is left untouched. (`docs/REUSE.md` §Platform findings.)

Exit checks: a deterministic fixture round-trips into a durable private bundle
✓; its request/profile/payload hashes verify ✓ (profile identity is a content
hash recorded in every bundle, and the recorded payload bytes are what a live
replay resends byte for byte); incomplete historical records are labelled
non-replayable with reasons ✓; sanitized export cannot silently replace the
exact original ✓ (`validateExportDestination` refuses private store directories,
input files, and symlinks even with `--force`). Offline verification makes no
network calls ✓.

M4a complete (including the M4d sanitized-export contract).

Related fix found while wiring capture into the config posture: capture settings were
read off `model.config`, which an **invalid** model status deliberately does not carry
(a rejected block must stay unreadable downstream). That made `model.capture.enabled:
true` alongside an unknown profile, a mismatched endpoint model, or unacknowledged
`enforce` report exactly like capture never having been requested — the operator saw a
status line saying OFF with no reason. `loadConfig` now passes the raw capture block to
`capturePosture` independently of the model status, so a refused model reports
"no evidence will be captured" while still collecting nothing and still keeping the
rejected settings unreadable.

### M4b - Offline replay and decision explanation

Goal: answer why a call was allowed, denied, or reviewed using recorded evidence,
without contacting the model or invoking bash.

- [x] Add a read-only inspect/replay command for an explicit capture path and request ID. Show deterministic rule/floor reasons, model proposal and validation/defer reason, effective source/outcome, intent unknowns, omissions, and `execution: not_observed` separately. (`scripts/replay.ts`: `--agent-dir`, `--request`, `--all`, `--field`, `--live`, `--acknowledge-live`; no flag selects the newest decision, which is the default, and `--latest` is deliberately not offered because an ambiguous selector is the failure mode being avoided. One line each for policy, proposal plus granted authority, effective decision and execution; omissions and masked shapes listed separately. Writes nothing.)
- [x] Replay response validation and aggregation from captured response evidence using the recorded profile contract. Re-evaluate policy/state construction only when the matching implementation/config is available; otherwise explain the compatibility gap rather than claiming the current implementation reproduces history. (`rescoreOffline` re-runs the real `aggregate()` against the recorded readings and the recorded band, and declines when no band or no aggregation was attributed instead of borrowing today's registry. State construction is deliberately not re-derived: a live replay resends the recorded payload bytes, so the input stays the historical one rather than a reconstruction.)
- [x] Distinguish evidence inspection, verified local replay, and a current-code counterfactual. Report recorded versus recomputed outcomes and field-level differences, including changed profile text, masking, budgets, or policy. (Recorded profile identity and question-text version print beside the registry values, so drift shows as text rather than being absorbed; `diverged` reports recorded versus recomputed outcome; live output is labelled a new endpoint reading and never merged into the recorded account.)
- [x] Refuse unsupported schemas, tampered artifacts, unavailable profile implementations, and incomplete captures with actionable reasons. Display untrusted command/response text with terminal-control sanitization, not shell interpolation. (`readCaptures` reports version mismatches and out-of-band segments; a bundle with no band or no attributed aggregation declines to re-score with a reason; every printed command, intent, fact, payload and response string passes through `visible()`. No shell is invoked on any replay path.)
- [~] Partly done. Covered: exact id selection with no fuzzy fallback, no-bundle inspection, shadow versus enforce proposal/authority distinction, defer and no-readings re-score, live refusal without acknowledgement, live refusal when no payload reached the transport, and byte-for-byte payload reproduction against the fixture endpoint (`src/replay.test.ts`, 16 tests; whole suite 464 pass, and offline replay is verified to make no `fetch` call with `globalThis.fetch` instrumented). Not covered: historical-version refusal against a second bundle schema generation, malformed-response re-validation, and changed-code diff reporting — all three need a second implementation or schema generation to diff against, which does not exist yet.

Exit checks: known allow/deny/defer fixtures reproduce their recorded local
outcomes ✓ (the re-score reproduces the allow, and a reading set that scores a
deny is reported as diverged rather than agreeing by construction); an incomplete
record can still be inspected but never passes as exact replay ✓ (no bundle ⇒ no
re-score and no live plan, each with a reason); inspecting dangerous command text
neither executes it nor sends it out ✓ (no bash on any replay path; `--live` is
refused unless acknowledged, and the acknowledged path is tested only against a
local fixture endpoint).

M4b complete except historical-version refusal, malformed-response re-validation
and changed-code diffing, which need a second schema or implementation generation
to compare against.

### M4c - Explicit scenario variants and repeatable live runs

Goal: compare deliberate experiments without editing live operator configuration
or overwriting baseline evidence.

- [x] Add a scenario override/diff command using explicit input artifacts and a validated experiment config. Allow documented overrides such as profile, intent, cwd, execution-context facts, or budgets; each override creates a separately identified derived scenario and preserves its parent and original provenance. (`src/scenario.ts`, `scripts/scenario.ts`: validated via `experimentSchema`; content-addressed immutable `pi-permissions-scenario/1` artifacts under `<agentDir>/pi-permissions-scenarios/`; `--request`, `--from-scenario`, `--experiment`, `--list`, `--show`, `--diff`.)
- [x] Distinguish offline re-aggregation of compatible captured readings from fresh model evaluation. A changed question/state/model requires a new response, not reuse of incompatible readings. User-authored intent/context overrides are experimental assumptions, not newly verified human authority. (`recordedReadingApplies` + `bundleCompatibilityIssues` allow offline re-aggregation only for compatible threshold-only switches with matching state kind, question text/version, model, and aggregation; input/question/model/chained changes return `recorded_unavailable`; authored intent sets `intentSource: "scenario-override"`, authored facts set `factsVerified: false`, and `allowedUnverified` flags any allow resting on authored context, measurement floors, or live runs.)
- [x] Make endpoint access an explicit live option with a specified endpoint/profile, bounded concurrency/deadlines, cancellation, and zero automatic retries. Do not inherit production enforce authority, write production config, or run candidate commands. Show what will be sent and require explicit consent for private raw artifacts. (`planLiveExperiment`, `scripts/experiment.ts`: offline by default; `--live --base-url <url>` without `--acknowledge-live` prints exact raw-context preview lines and refuses with zero fetches; per-variant `LiveConsent` bound to exact endpoint URL; basic-auth URLs rejected; shared `EndpointLimiter` + `CircuitBreaker` + `AbortSignal` cancellation + zero retries; credentials only via `MODEL_API_KEY` header.)
- [x] Persist immutable run manifests, exact transmitted payloads, validated response evidence, operational failures, latency, profile/model/build identities, and artifact hashes under privacy controls. Store no credentials; refuse accidental baseline overwrite and dangling temporary-file dependencies. (`src/private-store.ts`, `src/experiment.ts`: `pi-permissions-experiment-run/1` written via `O_CREAT | O_EXCL | O_NOFOLLOW` + `fchmodSync(0o600)` inside `0700` `<agentDir>/pi-permissions-experiments/`; persists `payloadJson`, `payloadHash`, readings/choices, usage, latency, operational failures/cancellations, `servedModel`, and explicit `serverBuildMetadata: null`; `runId` and `experimentIdentity` tamper-checked on read.)
- [x] Detect outcome/reading drift across repeated comparable runs. Separate server/profile/state changes from repeated-run variance; label runs with unavailable build metadata only partially comparable, and never imply bit-for-bit live reproducibility. (`compareManifests`, `formatManifestComparison`, `scripts/experiment.ts --compare`: classifies `comparable` (offline identical contract), `partially_comparable` (live with unavailable server build metadata), or `incomparable` (explicit `environmentChanges`), reporting per-variant outcome changes, reading deltas, choice/payload/served-model drift.)
- [x] Test scenario isolation, incompatible response reuse, explicit network opt-in, cancellation/failure persistence, manifest integrity, and comparison eligibility with deterministic endpoint fixtures. Keep any real live check opt-in and synthetic by default. (`src/scenario.test.ts`, `src/experiment.test.ts`, `src/m4c-scripts.test.ts`, plus rotated-symlink fix and tests in `src/capture.ts` / `src/capture.test.ts`.)

Exit checks: an operator can derive a scenario, inspect its diff, and compare two
mocked runs from durable artifacts ✓; baseline captures and production policy stay
unchanged ✓; a separate documented live command (`scripts/experiment.ts --live --base-url ... --acknowledge-live`) produces the same immutable manifest format ✓.

### M4d - Attributed regression intake and reviewed datasets *(moved to `~/code/decision-model-evals/quality/`)*

> **Scope transfer (2026-12-30):** Curated multi-source corpora, family-separated persistent splits, and cross-harness quality benchmarks now live in `~/code/decision-model-evals/quality/`. What remains in `pi-permissions` for M4d is only a **sanitized, secret-scanned export** from private Pi records/bundles into the generic `decision-model-evals/quality/` JSONL schema.

- [x] Add a secret-scanned, sanitized export mode to `scripts/export-labels.ts` that emits the harness-agnostic `decision-model-evals/quality/` JSONL schema (dropping Pi-private session tokens/secrets and refusing unscanned raw bundles). (`src/export.ts`, `scripts/export-labels.ts --format quality`, `src/export.test.ts` — emits `decision-quality-case/1`, strips `requestId`/`sessionId`/`turnId`/`toolCallId`/URLs/outbound payloads, anonymizes local home paths by default, scans all text fields plus `outbound.maskedShapes`, refuses secrets by default or redacts with `--redact-secrets` + post-redaction re-scan, preserves `reviewed` vs `human-click` vs `draft` provenance, refuses raw capture bundles in template/`--records`/`--labels` paths, and refuses writing inside private stores or through symlinks.)
- [ ] Tracked in `~/code/decision-model-evals/PLAN.md` (Quality): import bash-relevant regression fixtures with license/revision attribution, adjudicate labels with stable family IDs, enforce persistent leakage-safe splits, and keep used tuning rows separate from fresh holdout.

### M4e - Reports and operator verification *(split: cross-model reports moved to `~/code/decision-model-evals/quality/`)*

> **Scope transfer (2026-12-30):** Dataset-scale profile/model quality reporting moves to `~/code/decision-model-evals/quality/`. `pi-permissions` retains Pi-local verification (`bun run verify`, `test:pi`, `test:live`, and local capture/replay verification), and once `decision-model-evals/quality/` replaces them, transitional scripts (`compare-profiles.ts`, `measure-enforcement.ts`, `scenario.ts`, `experiment.ts`) may be trimmed out of `pi-permissions`.

- [x] Verify end-to-end Pi capture → sanitized export → `decision-model-evals/quality/` evaluation round-trip without executing candidate commands or changing production policy. (Verified 2026-12-30 via self-contained `Handler` → capture → export → replay test in `src/export.test.ts`, plus cross-repo round-trip into `~/code/decision-model-evals/quality/eval_systemone.py` against both loopback fixture and Jetson live; caught and fixed two live capture-pipeline bugs in `src/config.ts` and `src/adapter.ts`/`src/capture.ts`. See [`docs/M4-CAPTURE-REPLAY.md`](docs/M4-CAPTURE-REPLAY.md).)
- [x] Keep `bun run verify` green and re-run real Pi smoke tests (`bun run test:pi --consent`) whenever runtime/capture code changes; record any opt-in live check against Jetson `llama.cpp` `master` separately. (Verified 2026-12-30: `bun run verify` green with 547 tests, clean Git install + 22 Pi 1.12.0 smoke scenarios green, and opt-in live checks recorded in [`docs/M4-CAPTURE-REPLAY.md`](docs/M4-CAPTURE-REPLAY.md).)

Session-scoped grants are not part of M4: evaluation does not need additional
authority. Consider them later as an independent design with narrow explicit scope,
visible revocation, blacklist precedence, and no invisible persistence.

## M5 - Large corpus and Colab training *(moved to `~/code/decision-model-evals/training/`)*

> **Scope transfer (2026-12-30):** Corpus mining, family-separated train/dev/holdout packaging, and Colab-based model training (comparing SFT with weight-space programming / DSPy, exporting GGUFs, and gating deployment on `quality/` + `bench/` regressions) are owned by `~/code/decision-model-evals/training/`. `pi-permissions` consumes only the resulting pinned model identity and profile contract.

## M6 - Optional extensions (outline only)

Add a full-LLM reviewer only after model defer, with the same assessment/reason interface, bounded costs, provenance, and failure-to-human behavior. It does not override terminal policy/model denies. Additional tools, broader evidence collection, execution binding/sandboxing, and persistent grants are separate scope decisions, not hidden completion requirements for this bash-only plugin.

## Verification commands to establish

The implementing agent should make these real and document their exact arguments:

```sh
bun install --frozen-lockfile
bun run check
bun test
bun run verify               # offline: typecheck, lint/format, tests, schema consistency
MODEL_BASE_URL=http://host:port bun run test:live  # opt-in synthetic requests to configured live endpoint
bun run test:pi              # opt-in disposable Pi 1.12.0 runtime/install smoke tests
bun run evaluate            # text-only corpus evaluation, explicit profile/endpoint
```

No particular additional lint/format package is mandated; choose a small coherent toolchain. A Git installer may use npm/pnpm internally according to Pi settings: Bun is the development workflow requirement, not an excuse to require Bun inside the host or override Pi's installation machinery.

## Handoff discipline

Do not spend the initial implementation on monorepo onboarding, generalized authorizer infrastructure, npm publishing, older Pi compatibility, Python descriptor execution prototypes, full LLM review, or training. First prove a small standalone gate, then add deterministic policy and review reasons, then shadow the model, then harden/measure explicit enforcement. Preserve useful evidence for later without making later ambitions block each usable milestone.
