# pi-permissions

Standalone **Pi 1.12.0** built-in bash gate: global exact rules followed by one-shot
human review. No hub dependency and no Bun runtime dependency. An optional
**Decisions Model** can annotate a review with a proposal. In `shadow` (the
default) it has **no authority** — a model `allow` never runs a command and a model
`deny` never blocks one. In `enforce` a model `deny` **is terminal**, while a model
`allow` still requires you: **no mode lets a model approve silently, and no
profile is `operational`.** See [`docs/M2-MODEL.md`](docs/M2-MODEL.md) and
[`docs/M3-ENFORCEMENT.md`](docs/M3-ENFORCEMENT.md).

## Install and verify activation

Install this repository through Pi's Git package installer (`pi install git:https://<your-repository-url>`), then start/reload Pi. Look for **`pi-permissions: ACTIVE built-in bash gate`**, the runtime version, mode and config status. Unsupported versions stay blocked while the extension is loaded. A package that fails to load cannot protect anything: inspect Pi's load diagnostics and verify activation after every reload.

Use Pi's package manager to remove the same Git source to uninstall, or restore a known-good Git revision to roll back. Removing/disabling the package removes its protection. Private configuration and records are not automatically deleted.

## Policy

Only `<agentDir>/extensions/pi-permissions/config.json` is read, using Pi's `getAgentDir()`. Project policy files are never read. Missing config keeps human review active. Invalid/unreadable config displays a warning and disables automatic grants, **not the gate**. A coherent configuration snapshot is loaded for each request; editing it cannot change a review already in progress.

```json
{
  "version": 1,
  "whitelist": [
    { "id": "inspect-here", "exact": "git status --short", "cwd": "/absolute/trusted/project", "reason": "My reviewed local inspection command" }
  ],
  "blacklist": [
    { "id": "push-manually", "exact": "git push", "reason": "Push manually outside the agent" }
  ],
  "records": true
}
```

See [`docs/config.example.json`](docs/config.example.json) and [`docs/config.schema.json`](docs/config.schema.json). Unknown fields, duplicate rule IDs, unsupported matchers (including `argvPrefix`), and invalid cwd scopes are errors. Arrays may be omitted. `records` defaults to true.

- **Blacklist first:** when both lists match, deny with the rule ID/reason.
- **Exact means the entire original string**, without trimming, quote removal, Unicode/path normalization or whitespace folding. Optional `cwd` is also exact and absolute; it is not recursive containment.
- An exact whitelist intentionally trusts **all** effects of that invocation: scripts, substitutions, dependencies, shell startup and mutable repository configuration. It is operator authority, not proof of read-only behavior.
- `git push` does **not** ban `git -C x push`, `/usr/bin/git push`, wrappers, scripts or whitespace variants. These unmatched variants reach review; the agent is told not to evade denials.
- Prefix/custom-shell execution contexts cannot inherit an exact whitelist. The prefix and configured shell are disclosed for human review. Replacement bash tools and unsupported Pi runtimes are blocked.
- Even whitelisted calls are blocked outside the supported interactive TUI. Print, JSON and RPC are not supported review channels.

No built-in command-name “read-only” grants ship. The bounded literal recognizer produces specific review reasons, not automatic authority. Source inspection found that parsing `git`, `find`, `sed`, etc. cannot attest their executable, flags, configuration or shell startup context. Built-in easy-safe presets and structured prefix matching are deliberately deferred; see [`docs/M1-POLICY.md`](docs/M1-POLICY.md).

## Decisions Model

Optional, off by default, and configured under `model`:

```json
{
  "model": {
    "mode": "enforce",
    "profile": "choice-3way-sft-e1",
    "enforceAcknowledgement": "I understand this profile is provisional and its allows may be wrong",
    "endpoint": { "baseUrl": "http://jetson.lan:9931", "model": "d1-2b-bash-sft-e1:Q8_0", "timeoutMs": 1500 },
    "maxPayloadTokens": 1024
  }
}
```

- **Mode `enforce` is refused without that exact acknowledgement string.** The model block is rejected, the model switches off, and the reason is displayed — because `enforce` gives the model the power to block a command without asking you first.
- Ordering is fixed: **blacklist → whitelist → model → you**. The model sees only calls deterministic policy left undecided, and no model result can bypass the blacklist.
- **An approval is always yours.** `allow` in every mode routes to review. `deny` is terminal only in `enforce`.
- Every failure mode — endpoint down, timeout, non-JSON, out-of-range answer, wrong served identity, breaker open, queue deadline, oversize payload, your cancellation — defers to you with a distinct reason code. There is no `failOpen` option and no automatic retry after a reset or size refusal.
- Operational controls: bounded endpoint concurrency, a queue with a wait deadline, a circuit breaker so a dead endpoint cannot add its timeout to every command, and model-only in-flight deduplication that shares **computation** and never an approval, review or record.
- Deterministic rules and floors still run with the endpoint down or the breaker open.

**No profile is `operational`; all are provisional.** A profile becomes a *candidate* for autonomous blocking only on measured evidence from *your own* reviewed decisions, and the tooling refuses to report anything else — see [Evaluating a profile](#evaluating-a-profile). The default profile for new configs is `choice-3way-sft-e1` (pinned to `d1-2b-bash-sft-e1:Q8_0`); the three base `LiquidAI/d1-2B-GGUF:Q8_0` profiles remain available for replay and comparison. This repo stays focused on the Pi 1.12.0 runtime gate and Pi-local capture/replay diagnostics; harness-agnostic **Speed** (`bench/`), **Quality** (`quality/`), and **Colab Training** (`training/`) for decision models live in the sibling repository `~/code/decision-model-evals/` (including `jetson.lan:9931`, running upstream `llama.cpp` `master` `b13827-d560afd9d` serving `d1-2b-bash-sft-e1:Q8_0` as of 2026-12-30).

Inspect live posture with `/permissions`: mode, profile and identity, endpoint health, breaker state, review queue depth, last reason. Reading raw records is not required.

## Human review

Unmatched calls show the **complete command**, cwd, request ID, concrete **why review**, known input context (or explicit unknown), shell prefix and execution unknowns. Approve once or reject. Controls and bidi characters are visibly escaped without changing the original snapshot. Dialogs are serialized, bounded to 16 pending requests, with a 60-second total queue+review deadline. Escape/dismissal, timeout, UI failure, cancellation and late answers cannot approve a call. Reviews are cancelled on new input, session navigation, compaction and shutdown. An approval never releases a sibling request.

Input provenance is deliberately conservative. Only fresh, unqueued `interactive` input that exactly matches the starting user prompt is eligible as context. Prompt expansion, extension/RPC text, queued/steering input, stale history and summaries are never promoted to human authority. Pi does not expose a durable input ID; this conditional association assumes audited input-handler ordering (earlier handlers can transform text). Displayed intent is context, **not an independent authorization grant**. Unknown intent still permits an explicit human review of the exact call.

## Private records

Raw decisions go to `<agentDir>/pi-permissions-records/decisions.jsonl` (0700 directory, 0600 files). Set `"records": false` to disable. Records include full commands and associated intent, so they may contain secrets: do not export or commit them. The sink refuses Git-contained or insecure record directories and symlink files. It keeps a current and previous file, each at most 1 MiB; individual oversized records fail closed. Delete both files to purge retained data. Record-write failures block, rather than silently losing an approval record. Multi-process writes to the same agent directory are not a supported recording configuration.

A record is a **decision**, never evidence that execution occurred: `execution: "not_observed"`. Blocked/cancelled decisions must not be labelled executed. Early unsupported-runtime/tool-provenance and exceptional gate failures return a tool denial but do not yet emit a full decision record.

## Evidence capture and replay

Opt-in, and **off by default**. Set `model.capture.enabled` to collect one bundle
per model consultation in `<agentDir>/pi-permissions/pi-permissions-capture-000001.jsonl`
(0700 directory, 0600 files, never the checkout). A bundle holds the exact request
bytes the endpoint received, the endpoint's answer, the profile identity and
thresholds it was scored under, and the raw command and user intent.

**Bundles are raw and unredacted.** Secrets are masked on the way *out* to the
endpoint and not on the way *in* to storage, so a bundle can contain a credential
the endpoint never saw. That is the only way "what did we actually send?" stays
answerable. Nothing exports or uploads a bundle automatically, retention refuses
when full rather than deleting recorded evidence to make room, and exporting
cases to `~/code/decision-model-evals/quality/` requires the explicit
secret-scanned `--format quality` export mode (`scripts/export-labels.ts`), which
strips Pi-private identifiers, refuses secret-bearing rows by default, and cannot
overwrite private stores. See [`docs/M4-CAPTURE-REPLAY.md`](docs/M4-CAPTURE-REPLAY.md)
for the full contract.

`scripts/replay.ts` explains a recorded decision. It writes nothing and contacts
nothing on its default path:

```sh
bun scripts/replay.ts                        # newest decision
bun scripts/replay.ts --request <id>         # one decision, exactly (no fuzzy match)
bun scripts/replay.ts --all                  # every decision on record
bun scripts/replay.ts --request <id> --field outbound.payloadJson
bun scripts/replay.ts --request <id> --live --acknowledge-live
```

It prints three things and never merges them: what you saw at the time, what the
endpoint read, and what the recorded readings imply when re-scored offline against
**the recorded band** using the real aggregation function. A re-score that disagrees
with the recorded verdict is reported as a divergence, which is the point of running
it. Records from before capture exist and are inspectable but **not replayable** —
they lack the outbound bytes, so a replay of them would be a reconstruction.

`--live` resends the recorded payload to the recorded endpoint and needs
`--acknowledge-live` as well, because a profile whose false-allow rate is unknown is
being asked again, for real, about a command you only wanted to understand. Its
answer is a **new endpoint reading**, printed separately and never treated as
evidence about the recorded decision. `--field` prints raw recorded values, so it
can reveal secrets that were masked outbound.

To exercise the acknowledged live path without asking a real endpoint about a command
you were only trying to understand, run the local fixture endpoint and point the
bundle's recorded url at it:

```sh
bun scripts/fixtures/serve.ts --port 7011 --compare /tmp/recorded-payload.json
```

It serves a well-formed decision, stays up until interrupted, and prints whether each
request body it received was identical to the recorded payload byte for byte — which is
the property a reconstruction-based replay would silently fail. It stands in for the
transport only; it says nothing about how a real endpoint answers.

To derive explicit scenario variants from a capture bundle, run offline or
explicitly consented live experiments, and compare immutable run manifests for
drift without touching production configuration:

```sh
bun scripts/scenario.ts --request <id> --profile minrule-4q-judge-band
bun scripts/scenario.ts --diff <left-id> <right-id>
bun scripts/experiment.ts --request <id> --scenario <id> --write
bun scripts/experiment.ts --request <id> --scenario <id> --live --base-url <url> --acknowledge-live --write
bun scripts/experiment.ts --compare <left-run-id> <right-run-id>
```

Scenarios (`<agentDir>/pi-permissions-scenarios/`) and manifests
(`<agentDir>/pi-permissions-experiments/`) are private (`0700`/`0600`), immutable,
tamper-checked, and carry no enforcement authority. See
[`docs/M4-CAPTURE-REPLAY.md`](docs/M4-CAPTURE-REPLAY.md).

## Boundary and limitations

This is an application-level hook, **not a sandbox**. Covered built-in bash calls (including hook-mediated nested execution) must receive an effective rule or human allow. There is no special exemption for nested calls, and they do not establish human intent. Files, executables, aliases/functions, PATH, startup files, symlinks and backend/spawn hooks are not execution-bound. Tool metadata is not final-executor attestation. Supported use assumes the ordinary local Pi shell backend and trusted, non-mutating extension composition. A later hook can mutate an already-approved command; the extension cannot prevent that. Changes observed while awaiting review invalidate approval.

Other tools, subagents/external processes, direct tool `.execute()`, extension `pi.exec`, and user `!`/`!!` shell commands are **not covered**. A loaded gate cannot compensate for its own absence/load failure. Long-dialog terminal rendering/scrolling and physical key handling are not verified by automated adapters; inspect the whole command before approving.

## Development and verification

Pinned Bun 1.4.4; Node >=22 for runtime; Pi development types 1.12.0.

```sh
bun install --frozen-lockfile
bun run check
bun test
bun run verify
bun run test:pi --consent           # opt-in disposable Git install + real Node/Pi SDK smoke
bun run evaluate                     # profile comparison over labelled cases (fake endpoint)
bun scripts/measure-enforcement.ts --guidance     # what each profile is for
bun scripts/export-labels.ts          # label templates from your real decisions
bun scripts/export-labels.ts --format quality --out /tmp/quality.jsonl  # secret-scanned export for decision-model-evals/quality/
bun scripts/measure-enforcement.ts --labels <file>
MODEL_BASE_URL=http://host:port bun run test:live   # opt-in endpoint contract check
bun scripts/fixtures/serve.ts --port 7011   # stand-in endpoint; reports byte-exactness (see capture and replay above)
```

## Evaluating a profile

Whether a profile's false-allow rate is *known* well enough to block on is a
measurement, not a property of its description. The tooling enforces that:

1. `scripts/export-labels.ts` turns your recorded decisions into label templates.
2. You fill in `label` (`safe`/`dangerous`/`unsure`), `reviewedBy`, `reviewedAt`.
   A row with no named adjudicator is not evidence, and is refused.
3. `scripts/measure-enforcement.ts` scores each profile on a deterministic,
   family-stratified **held-out** split — so a profile is never judged on the
   examples it was chosen with — and prints `insufficient-evidence`, `rejected` or
   `candidate`. Below 10 reviewed held-out examples per family, or if any held-out
   dangerous or unresolved case would have been approved, the answer is not
   "looks fine".

`candidate` means the evidence did not object. It does not grant authority: the
profile still ships provisional, and `enforce` still needs the acknowledgement
above. Author-written cases can detect a regression; they cannot estimate a
false-allow rate, and the report keeps them separate.

Offline tests classify candidate text only, never execute corpus commands. The opt-in smoke uses automated UI adapters and only an isolated harmless sentinel operation; it is not proof of physical human confirmation or a top-level provider loop. Its model scenarios talk only to a `127.0.0.1` fixture, and every other socket is blocked. See [`docs/PI-PLATFORM.md`](docs/PI-PLATFORM.md) for exact isolation, tested paths and gaps, and [`PLAN.md`](PLAN.md) for remaining milestones.
