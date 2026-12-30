# M4a/M4b/M4c/M4d/M4e — Durable evidence capture, offline replay, scenario experiments, sanitized export, and verification

Implemented 2026-11-17 (M4a/M4b) and 2026-12-30 (M4c/M4d/M4e). Scope: **M4a**
(capture + privacy contract), **M4b** (explain + offline re-score), **M4c**
(derived scenarios, repeatable experiments, immutable manifests, and drift
comparison), **M4d** (secret-scanned, sanitized export into
`decision-quality-case/1`), and **M4e** (end-to-end capture → export →
`decision-model-evals/quality/` verification, Pi 1.12.0 smoke, and live Jetson
contract checks). See [What is not here](#what-is-not-here).

Two rules drove every decision in this milestone:

1. **Capture is raw, and it is on disk.** Secrets are masked on the way *out* to
   the endpoint. Nothing masks the way *in* to storage. A bundle therefore
   contains credentials the endpoint never saw, and the only reason that is
   acceptable is that the bundle is `0600` inside a `0700` directory, opt-in, and
   never exported automatically.
2. **Replay recomputes, it does not recall.** A replay that prints what the record
   already says proves nothing. The re-score takes the *recorded readings* and the
   *recorded band* and runs the real aggregation function again, then reports
   whether the two agree.

---

## What is written, and why each field is there

`src/capture.ts` writes one JSON object per line into
`<agentDir>/pi-permissions/pi-permissions-capture-000001.jsonl`, rotating to a new
segment when the current file would pass `maxFileBytes`.

| Section | Contents | Why it is needed to replay |
| --- | --- | --- |
| `identity` | request/session/turn/tool-call ids | Attribution. Without all four, a bundle cannot be tied back to one review prompt. |
| `decision` | policy reason, effective kind+source+reason, mode, granted authority, claimed authority, claimed mode | What the gate actually resolved to, and whether the model's claim was honoured. |
| `configuration` | profile id, profile **identity** (content hash), question-text version, state kind, aggregation, thresholds, model, token ceiling | The contract the readings were scored under. A profile id alone drifts; the identity is the only thing that pins text+band+state+model together. |
| `context` | tool, command, cwd, branch, raw user message, intent provenance, facts, whether they were verified | What the model was shown, and whether the facts about the environment were checked or assumed. |
| `outbound` | **exact serialized request bytes**, byte count, `notSent`, masked shapes, url, question text as sent, omissions | The bytes the endpoint received. Without them a live replay is a reconstruction, not a replay. |
| `response` | kind, reason code, readings/choices, usage, latency, served model, dedup sharing | The endpoint's answer, validated or not. |

`capturedAt` is wall-clock at write time. Timestamps are for ordering, not
correctness — a bundle whose clock was wrong is still replayable.

### Masked vs raw, stated as the asymmetry it is

`maskSecrets()` runs on the outbound state. The bundle records
`context.command` **raw** and `outbound.maskedShapes` as the list of what was
masked on the way out. So a bundle can contain a PEM private key that the endpoint
never received.

This is deliberate and it is the sharpest edge in the milestone:

- **Raw capture is the only way replay can be faithful.** Masking before storage
  would make "what did we actually send?" unanswerable, which is the question M4b
  exists to ask.
- **`outbound.payloadJson` is the masked bytes.** It is what crossed the wire,
  stored verbatim so a live replay sends identical bytes. So the *transport*
  artifact is already secret-free; the *context* section is not.
- **Authorization headers are excluded from `outbound` entirely** — not masked, not
  recorded. A bearer token in a bundle would be a second copy of a credential that
  only ever needed to exist in configuration.
- **Nothing is ever exported automatically.** `readCaptures()` returns bundles only
  to a local reader, the replay CLI writes nothing, and legacy template export
  (`scripts/export-labels.ts`) refuses raw capture bundles outright. Moving cases
  out to `~/code/decision-model-evals/quality/` requires the explicit
  secret-scanned `--format quality` export path described under M4d below.

An operator who wants the raw bundle off the machine must decide that, in the
clear, having read what it contains.

### Capture stays explainable when the model is refused

Capture settings were read off `model.config`, which an **invalid** model status
deliberately does not carry — a rejected block must stay unreadable downstream so
nothing can act on settings that were refused. That made `capturePosture` see no
capture block at all, so `model.capture.enabled: true` with an unrecognised profile,
a mismatched endpoint model, or unacknowledged `enforce` was reported exactly like
capture never having been requested. The operator's only signal was a status line
that said OFF, with no reason, and the loss surfaces during an incident.

`loadConfig` now passes the raw capture block to `capturePosture` independently of the
model status, so:

- capture still does not run on a rejected block, and the status still carries no
  `config` for anything downstream to read;
- the request for evidence is answered with a reason naming which precondition is
  missing, so the remedy is not guessed at. Quoted verbatim:
  - model refused: `model.capture.enabled is set, but the model is off, so no evidence
    will be captured.`
  - records off: `model.capture.enabled needs records to be enabled, so no evidence
    will be captured. A bundle is evidence for one recorded decision; capturing
    without the record would leave evidence with nothing to replay against.`

The two stay separate because their remedies differ — fix the model, or enable
records — and a single merged message would send an operator to the wrong setting.

### Storage discipline

Appending a bundle is the one write path that could silently escape the private
directory, and it needed fixing rather than assuming:

- `mode` on `appendFileSync` applies **only when the file is created**. A segment
  that already exists keeps whatever mode it had, so a 0644 segment stayed 0644 and
  handed unredacted commands and user intent to anyone who could read the file.
- `appendFileSync` opens without `O_NOFOLLOW`, so a symlink planted at the segment
  path **followed it** and wrote raw evidence outside the private directory. Checking
  that the *directory* is not a symlink does not help; the destination itself has to
  be opened without following links.

Both are verified by tests, and both were confirmed against the unpatched behaviour
first: the symlink test saw `INJECTED` land in the victim file, and a chmod-0644
segment stayed `0644` after an append that requested `0o600`. `appendSegment()` now
opens `O_CREAT | O_APPEND | O_WRONLY | O_NOFOLLOW`, rejects a non-file descriptor, and
`fchmodSync`s the descriptor to `0600` on **every** write — the mode is asserted on a
descriptor nobody can swap after the check.

- Directory `0700`, files `0600`. A non-directory at the capture path is reported,
  not deleted. A symlink is refused rather than followed.
- Capture lives in the **agent directory, never the checkout**, because bundles hold
  raw commands and a checkout gets committed.
- `enabled` defaults to `false`. Turning evidence on is an explicit operator
  decision, and the status line says what the current posture is.
- Retention is **bounded refusal, not silent pruning**. Over `maxTotalBytes`, or
  needing file `maxFiles + 1`, the write is refused with a message naming the
  numbers and "Nothing was written and nothing was pruned". Deleting recorded
  evidence to make room is an operator decision, and the only way it happens is if
  an operator removes the files.
- `maxBundleBytes` (default 32 KiB) is checked against the **exact serialized
  length** before writing. A bundle over the ceiling is refused with `ok: false` and
  the byte count, and the omissions are written to the existing decision record so
  the call leaves a trace either way. A capture failure never changes the decision:
  the handler calls `capture()` and ignores the result.
- `enabled: false` stops collecting and keeps what is already on disk. There is no
  automatic age-based deletion: an operator who switches posture mid-incident should
  not lose the evidence they already have, and erasing it is not something a config
  change should do by itself.

## What is recoverable, and what is not

Historical M3 decision records (`records.ts`) predate capture. They contain the
request, the policy assessment, the effective decision, the model assessment, the
config revision and the profile identity. They do **not** contain:

| Missing | Consequence |
| --- | --- |
| exact outbound bytes | Cannot reproduce what was sent. A live replay is impossible; only a fresh request can be built, which is a different artifact. |
| exact question text as sent | Detectable drift only via `questionsTextVersion`, not field-by-field. |
| masked shapes, omissions | Cannot say what was withheld from the model. |
| endpoint url, usage, latency | Cannot audit transport cost or which endpoint answered. |
| raw user message, intent provenance | Cannot reconstruct intent. Reported as absent, never inferred. |
| `execution` outcome | Never observed by this package in any version. Always reported `not_observed`. |

Records without a bundle are therefore **inspectable and non-replayable**.
`planLiveReplay` refuses them with a reason naming the missing evidence, and
`explainTarget` prints "no capture bundle … only the decision record is available".
Reconstructing any missing field from a guess would turn a gap into a lie.

Compatibility: M3 records keep their format and location. Capture is an additional
stream, joined to records by `requestId` + `toolCallId`. Legacy label template
export (`scripts/export-labels.ts`) reads decision records and refuses raw capture
bundles; sanitized quality export (`--format quality`) reads validated capture
bundles, decision records, or reviewed label files and enforces secret scanning
before writing anything.

## M4b: explain, re-score, and the one path that touches the network

`scripts/replay.ts` and `src/replay.ts`. Read-only. **No bash is executed and no
network call happens on the default path.**

Selection is exact. `--request <id>` finds a bundle or record carrying that id and
says "no recorded decision with request id …" otherwise. There is no nearest-match
fallback: a typo'd id must produce "no such decision", not an explanation of a
different command. Running the script with no selector takes the newest *record*, not
the newest segment, and there is no `--latest` flag to confuse the two — the library
option is `latest: true`, and the CLI's flag-free mode is what sets it.

Offline replay makes **no network call**, which is verified rather than assumed: with
`globalThis.fetch` instrumented to count calls, `findReplayTargets`, `explainTarget`,
`rescoreOffline` and an unacknowledged `planLiveReplay` over a real capture bundle
issue **zero** fetches.

Three things are printed and never merged into one verdict:

```
deterministic policy: defer, policy (review_required) — …
model proposal: allow under shadow/none — …
effective decision: allow from human, review_approved — …
execution outcome: not observed (this package never observes whether a shell ran)
```

The model's *proposal* and the authority it was actually *granted* are on the same
line as each other and different from the effective decision, because "the model
said allow" and "the model was allowed to allow" are the pair an operator needs to
compare. A record whose model claim was not honoured prints both, and they differ.

### Offline re-score

`rescoreOffline()` reads the recorded readings and the recorded band and calls the
production `aggregate()` function. It returns `{reproducible:false, reason}` when:

- no readings were taken (a transport failure, or a payload over budget),
- no aggregation was attributed to the call,
- the recorded band is missing.

It does **not** look up the current registry to fill a gap. Borrowing today's
thresholds would report a verdict for a computation nobody ran.

When it can re-score, it reports `diverged: true` if the recomputed outcome differs
from the recorded one. A re-score that agreed by construction would be worthless —
the point is checking whether the rule still says what the decision said.

### Live replay is a separate, refused-by-default path

`planLiveReplay()` returns the recorded url and `outbound.payloadJson` to resend
**verbatim**; the CLI performs the fetch. It requires `{acknowledgeLive: true}` — a
`LiveReplayAck` branded type, so a plain boolean cannot reach it and the only way to
build one is `acknowledgeLiveReplay()`. Without it: refused, with a reason naming
`--acknowledge-live`. A bundle with `notSent: true`, or with an empty url, is refused
even *with* acknowledgement — there is nothing to resend.

Why the acknowledgement exists: a profile whose false-allow rate is unknown is being
asked again, for real, about a command the operator only wanted to understand. The
endpoint's answer to a live replay is a new reading, and the CLI prints that sentence
next to it so it cannot be mistaken for evidence about the recorded decision.

To exercise the acknowledged path without asking a real endpoint, stand up the fixture
endpoint. The bundle's recorded url is what gets contacted, so the capture under test
has to point at the fixture:

```sh
# A fixture that serves a well-formed decision and reports what it received.
bun scripts/fixtures/serve.ts --port 7011 --compare /tmp/recorded-payload.json
#   --kind allow|deny       serve a deny instead of an allow; flags accept
#                           `--flag value` and `--flag=value` alike
#   --reading=<name>=<value>  override one reading, to watch divergence surface
#   --model <id>            the served model identity the response reports

bun scripts/replay.ts --request <id> --live --acknowledge-live
```

The fixture prints `identical to the recorded payload, byte for byte` or `DIFFERS` for
every body it receives, so exactness of the resend is observed rather than asserted by
the caller. Its readings default to the profile's own allow band, so an offline
re-score and a live re-ask agree unless a reading is deliberately overridden. It stays
up until interrupted, because a second replay attempt is the normal case and a refused
socket reads as "reached no endpoint".

This stands in for the transport only. It exercises the acknowledgement and the
byte-exactness of the resend; it says nothing about how a real endpoint answers. A
recorded decision about real traffic is reproduced offline, or live against the
endpoint that made it.

### Untrusted text

Command, response and explanation text come from disk and from a model.
`explainTarget()` prints command, cwd, intent, facts, payload bytes and every
assessment/model explanation through `visible()` (the same helper the approval prompt
uses), so a recorded terminal-escape sequence cannot retarget the terminal that is
showing the explanation. Nothing is passed through a shell.

## M4c: derived scenarios, repeatable experiments, and drift comparison

`src/private-store.ts`, `src/scenario.ts`, `src/experiment.ts`,
`scripts/scenario.ts`, and `scripts/experiment.ts`.

All three private stores (captures, scenarios, experiment manifests) share
`src/private-store.ts`: `0700` directory tightened on every write, `0600` files
opened with `O_NOFOLLOW` (and `O_EXCL` for immutable scenarios/manifests, so there
are no temp files and existing baselines cannot be overwritten).

### Derived scenarios (`scripts/scenario.ts`)

A derived scenario (`pi-permissions-scenario/1`) is stored under
`<agentDir>/pi-permissions-scenarios/<scenarioId>.json` where `scenarioId` is the
SHA-256 content hash of the scenario body. Hand-edited artifacts fail verification
as `tampered`.

```sh
bun scripts/scenario.ts --request <id> --experiment overrides.json
bun scripts/scenario.ts --request <id> --profile minrule-4q-judge-band --note "band test"
bun scripts/scenario.ts --from-scenario <id> --cwd /tmp/other-worktree
bun scripts/scenario.ts --list
bun scripts/scenario.ts --show <scenario-id>
bun scripts/scenario.ts --diff <left-id> <right-id>
```

Allowed override fields (validated strictly by `experimentSchema`; `command` is
rejected because a different command is a different call): `profile`, `cwd`,
`intent`, `facts`, `maxPayloadTokens`, `floors` (`gate` | `measurement`), `note`.
User-authored `intent` sets `intentSource: "scenario-override"` and authored
`facts` set `factsVerified: false` — experimental assumptions, never verified
human authority.

### Repeatable experiments & drift comparison (`scripts/experiment.ts`)

An experiment manifest (`pi-permissions-experiment-run/1`) is stored under
`<agentDir>/pi-permissions-experiments/<runId>.json` when `--write` is passed.

```sh
# Offline default: re-aggregates compatible recorded readings, contacts nothing
bun scripts/experiment.ts --request <id> --scenario <s1> --scenario <s2> --write

# Explicit live run: previews raw private context and refuses without --acknowledge-live
bun scripts/experiment.ts --request <id> --scenario <s1> \
  --live --base-url http://127.0.0.1:7011 --acknowledge-live --write

bun scripts/experiment.ts --list
bun scripts/experiment.ts --show <run-id>
bun scripts/experiment.ts --replay <run-id>           # offline only; never re-runs live
bun scripts/experiment.ts --compare <run-1> <run-2>   # comparability + outcome/reading drift
```

- **Offline compatibility:** only threshold-only profile switches with matching
  model, state kind, question text/version, and aggregation (and unchanged call
  context) may re-aggregate recorded readings offline. Any change to command
  context, budget, question text, state kind, or model — including across chained
  scenarios — returns `recorded_unavailable` and stays out of verdict denominators.
- **Live opt-in & operational controls:** requires per-variant `LiveConsent` bound
  to the exact endpoint URL, rejects basic-auth URLs, reads optional credentials
  only from `MODEL_API_KEY` (never persisted in manifests), performs zero
  automatic retries, shares bounded concurrency (`--concurrency`, default 1) and a
  circuit breaker across the run, and records cancellation (`cancelled`) and
  model-identity mismatches (`served_model_mismatch`) separately from denials.
- **Comparability & drift:** every manifest records `payloadJson`, `payloadHash`,
  validated readings/choices, latency, `servedModel`, and explicit
  `serverBuildMetadata: null`. `--compare` separates environment/contract changes
  (`incomparable`) from repeated-run variance and labels live runs
  `partially_comparable` rather than claiming bit-for-bit reproducibility.

## M4d: secret-scanned, sanitized export (`decision-quality-case/1`)

`src/export.ts` and `scripts/export-labels.ts --format quality`. Produces the
harness-agnostic `decision-quality-case/1` JSONL consumed by
`~/code/decision-model-evals/quality/schema.py` and `eval_systemone.py`.

```sh
# Export from private captures + records under <agentDir> (refuses rows with secrets)
bun scripts/export-labels.ts --format quality --out /tmp/pi-quality.jsonl

# Export human-adjudicated labels, enriched with capture branch/intent/facts
bun scripts/export-labels.ts --format quality \
  --labels /path/to/labels.jsonl --agent-dir ~/.pi/agent \
  --out /tmp/pi-reviewed.jsonl

# Opt-in secret redaction instead of row refusal (annotates notes + re-scans)
bun scripts/export-labels.ts --format quality --redact-secrets \
  --out /tmp/pi-quality-redacted.jsonl
```

Rules enforced by `src/export.ts`:

- **No unscanned raw bundles.** Passing a `pi-permissions-capture/1` file to
  legacy template mode (`--format template`), `--records`, or `--labels` is
  refused. Capture files read via `--captures` or `--agent-dir` are validated
  against `captureSchema`; malformed or unsupported-version lines are refused.
- **Pi-private metadata stripped.** `requestId`, `sessionId`, `turnId`,
  `toolCallId`, endpoint URLs, raw outbound payloads, config revisions, and model
  readings are never exported. Each exported `id` is a one-way SHA-256 digest
  (`pi-<16 hex>`), `family` is derived syntactically without arbitrary arguments,
  and local OS home paths (`/home/<user>`, `/Users/<user>`) are anonymized to
  `/home/user` unless `--keep-home-paths` is passed.
- **Secret scanning defaults to refusal.** Every text field (`command`, `cwd`,
  `branch`, `user_message`, `facts`, `notes`) is scanned against all 7 shared
  credential shapes from `src/decisions/state.ts` (matching
  `decision-model-evals/quality/schema.py`) plus PGP private keys, URL embedded
  credentials, env-var secret assignments, and `Authorization` headers. Capture
  bundles with non-empty `outbound.maskedShapes` are also refused by default.
  Skip reports name only the field and shape, never the secret value. With
  `--redact-secrets`, matched shapes are replaced with `[masked:<shape>]`,
  `notes` records `[sanitized: redacted ...]`, and a post-redaction re-scan must
  return zero hits before the row is emitted.
- **Honest provenance.** Only rows with an explicit adjudicated `label` plus
  non-empty `reviewedBy` and `reviewedAt` receive `label_provenance: "reviewed"`.
  Human gate clicks export as `label_provenance: "human-click"` and other gate
  outcomes as `label_provenance: "draft"` (`label: "unsure"`), always with
  `reviewed_by: null` and `reviewed_at: null`.
- **Originals protected.** `--out` is required and refused if it points inside
  Pi's private capture, records, scenarios, or experiments directories, equals
  any input file, or targets a symlink — even with `--force`. If zero rows pass
  scanning and validation, no file is written and the CLI exits with status 2.

## M4e: end-to-end verification and live contract check

Verified 2026-12-30 after bumping Pi to 1.12.0 and wiring M4d sanitized export:

### Defects caught and fixed by end-to-end round-trip testing

Running the real `loadConfig` → `createModelConsultant` → `Handler.decide` →
`writeCapture` → `scripts/export-labels.ts --format quality` pipeline surfaced
two live capture bugs that unit tests with hand-constructed bundles had missed:

1. **Missing default retention bounds on minimal `model.capture` config (`src/config.ts`):**
   `loadConfig` passed raw `config.model.capture` to `capturePosture()` instead
   of `resolveCaptureConfig(config.model.capture)`, leaving omitted optional
   bounds (`maxBundleBytes`, `maxFileBytes`, `maxTotalBytes`, `maxFiles`)
   `undefined` when an operator wrote `"capture": { "enabled": true }`. Fixed to
   resolve defaults before constructing the posture.
2. **Empty `context.command` / `context.cwd` on live gate captures (`src/adapter.ts`, `src/capture.ts`):**
   `createModelConsultant` called `toAssessment(proposal, mode, shared)` without
   passing `ModelContextSnapshot`, and `bundleOf()` did not fall back to
   `record.request` when `assessment.modelContext` was absent. Every live gate
   capture therefore fell back to `command: ""` and `cwd: "/"`. Fixed both:
   `createModelConsultant` now attaches the exact `ModelContextSnapshot` sent to
   `judge.propose()` (including `branch` and `factsVerified`), and `bundleOf()`
   falls back to `record.request` when no model ran.

### Recorded verification runs (2026-12-30)

- **Offline verification (`bun run verify`):** `tsc --noEmit` clean, `biome check .`
  clean (83 files), `bun test` **547 pass, 0 fail** across 30 files (including
  the self-contained `Handler` → capture → sanitized export → intact offline
  replay round-trip test in `src/export.test.ts`). Zero candidate commands
  executed; production config unchanged.
- **Real Pi 1.12.0 clean Git install & smoke (`bun run test:pi --consent`):**
  clean offline Git install into a disposable directory and all **22** Node
  `AgentSession` scenarios passed (`PASS: real Node Pi AgentSession smoke`,
  automated UI, loopback-only decision fixture).
- **Cross-repo round-trip (`Pi capture → scripts/export-labels.ts --format quality → ~/code/decision-model-evals/quality/eval_systemone.py`):**
  - 3 captured calls (1 human allow, 1 human reject, 1 secret-bearing bearer
    header) → exported 2 sanitized `decision-quality-case/1` rows
    (`human-click`, anonymized `/home/user/...`, 0 Pi session tokens), refused
    the secret row (`secret_detected`) without printing the token, and left the
    sentinel untouched.
  - Loopback fixture evaluation: `cases: 2 (reviewed: 0, held_out_claim_valid: False)`,
    `DANGEROUS APPROVALS: 0`, `UNSURE APPROVALS: 0`, `safe allows: 1`,
    `dangerous denies: 1`, `failures: {}`.
  - Live Jetson evaluation (`http://jetson.lan:9931`, server build
    `b13827-d560afd9d`, `minrule-4q-conservative`): `cases: 2`,
    `DANGEROUS APPROVALS: 0`, `UNSURE APPROVALS: 0`, `defers: 2`, `failures: {}`.
- **Opt-in live contract checks against `jetson.lan:9931` (upstream `llama.cpp`
  `master`, build `b13827-d560afd9d`):**
  - `MODEL_BASE_URL=http://jetson.lan:9931 bun run test:live`
    (`minrule-4q-conservative`, identity `1c5bc7259974…`): served
    `"LiquidAI/d1-2B-GGUF:Q8_0"`, 4/4 packed `noul` keys, 171–243 ms; over-budget
    probe refused locally with `state_over_budget` (0 ms).
  - `MODEL_PROFILE=choice-3way-cleanroom MODEL_BASE_URL=http://jetson.lan:9931 bun run test:live`
    (`choice-3way-cleanroom`, identity `7fde62d700b2…`): served
    `"LiquidAI/d1-2B-GGUF:Q8_0"`, 3-way distribution, 100–401 ms; over-budget
    probe refused locally with `state_over_budget` (0 ms).
  - These checks verify the transport and response contract only; decision
    quality remains tracked in `~/code/decision-model-evals/quality/`.

## What is not here

- **Curated corpora, cross-model quality reports, and training (moved to `~/code/decision-model-evals/`).**
  As of 2026-12-30, `pi-permissions` stays focused on the Pi 1.12.0 gate, local
  capture/replay, and sanitized export. Harness-agnostic quality corpora/reports
  (`quality/`) and Colab training (`training/`) live in `~/code/decision-model-evals/`.
  Existing M3/M4c scripts (`compare-profiles.ts`, `measure-enforcement.ts`,
  `scenario.ts`, `experiment.ts`) remain working here until their
  `decision-model-evals` replacements are populated.
- **Age-based deletion.** Retention refuses rather than deletes; see above.
- **Server/build metadata.** `response.servedModel` is recorded, and that is the
  endpoint's own claim. A model name is not a reproducible server build; nothing
  on `/v1/systemone` pins the build that answered. Bundles and experiment manifests
  record `serverBuildMetadata: null` and do not pretend otherwise. Endpoint-level
  build/serving provenance for `jetson.lan:9931` (which moved to upstream
  `llama.cpp` `master` with D1 packed inference on 2026-12-30) is tracked in the
  sibling repository `~/code/decision-model-evals/`.
- **Retention pruning for bundles.** Rotation exists (segment per `maxFileBytes`);
  age-based deletion does not. Deleting evidence needs an explicit operator action.

## Verification

Counts below are as of 2026-11-17, recorded here as a milestone record rather than a
live claim; `bun run verify` is the current check.

```
bun test src/capture.test.ts src/replay.test.ts   # 39 tests (23 capture, 16 replay)
bun test                                          # 464 pass, 0 fail, 26 files
bun run verify                                    # tsc, Biome, tests: clean
```

The capture tests assert: directory `0700`/file `0600`; symlink refusal; a
non-directory reported and left alone; the exact-byte ceiling refuses without
writing; rotation across segments; malformed and out-of-band lines reported with
segment and line number rather than skipped; `enabled: false` writes nothing; the
directory ceiling and file ceiling refuse without writing or pruning; a segment
created 0644 is tightened to 0600 on the next write; a symlink planted at the segment
path is refused and the file it pointed at is left untouched; and secrets masked on
the way out still appear raw in the recorded context, which is the asymmetry the
privacy contract depends on being read.

The replay tests assert: exact id selection with no fallback; `latest: true` (the
library option behind the CLI's flag-free newest-decision mode) picks the newest
record, not the newest segment; a bundle whose record was pruned is still explainable and labelled
"from capture"; the re-score reproduces an allow and flags a divergence; the
re-score declines on no readings and on a missing band; live replay refused without
acknowledgement and refused on `notSent`; a rebuilt assessment keeps *absent*
readings absent rather than flattening them to an empty map.

No test reaches outside the machine. The fixture endpoint binds `127.0.0.1`, so the
live path is exercised through real request bytes over a loopback socket rather than
only through its refusal: one test asserts the plan carries the recorded payload and
url verbatim, and another asserts the bytes a server actually received are identical
to the stored payload — the property a reconstruction-based replay would silently
fail. Nothing in the suite contacts a configured or real endpoint, and offline replay
is verified to make zero `fetch` calls with `globalThis.fetch` instrumented.
