/**
 * Explanation and local reproduction of a recorded decision (PLAN.md M4a).
 *
 * The operator's question is usually "why did this get blocked, and would it
 * happen again?". Three answers exist, and they are deliberately kept apart:
 *
 * 1. **What was shown.** The mask stage, the shapes it replaced, and the exact
 *    payload that reached the transport, read from the bundle rather than
 *    rebuilt — rebuilding it would let a replay claim input it never sent.
 * 2. **What was read.** Endpoint readings, latency and usage, as recorded.
 * 3. **What that implied.** The aggregation re-scored here, offline, against the
 *    thresholds recorded with the bundle. No model is contacted.
 *
 * A replay that contacts the real endpoint is a different operation
 * (`replayLive`), and it is refused unless the caller acknowledges it: a model
 * whose false-allow rate is unknown has no business being asked again for real
 * about a command an operator is only trying to understand. Anything that has
 * drifted since capture — profile identity, question text, thresholds — is
 * reported as a difference rather than absorbed, because a change to any of them
 * invalidates the comparison the operator is asking for.
 */

import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { visible } from "./ask.js";
import {
  bundleFromCall,
  type CaptureBundle,
  type CaptureIssue,
  readCaptures,
} from "./capture.js";
import { aggregate } from "./decisions/aggregate.js";
import {
  aggregateChoice,
  type DecisionLabel,
  decisionLabelPhrase,
} from "./decisions/choice.js";
import {
  type DecisionProfile,
  getProfile,
  profileIdentity,
} from "./decisions/profile.js";
import type { ProposalOutbound } from "./decisions/propose.js";
import { MINRULE_QUESTIONS } from "./decisions/questions.js";
import type { MaskShape } from "./decisions/state.js";
import type { DecisionRecord } from "./handler.js";
import type { Assessment, ModelAssessment } from "./request.js";

/** Records live `decisions.jsonl` plus the one file rotation left behind. */
const RECORD_FILES = ["decisions.jsonl", "decisions.previous.jsonl"];

export interface RecordRead {
  readonly records: readonly DecisionRecord[];
  /** Files that were unreadable or held a line that is not a decision record. */
  readonly issues: readonly string[];
}

/**
 * Read recorded decisions from outside the live process.
 *
 * Records are the authoritative account of what was *shown* and decided; capture
 * bundles are the account of what was *sent*. Neither is promoted into the other:
 * a record has no payload, and a bundle has no human-visible text.
 */
export function readDecisionRecords(agentDir: string): RecordRead {
  const directory = join(agentDir, "pi-permissions-records");
  if (!existsSync(directory)) return { records: [], issues: [] };
  if (lstatSync(directory).isSymbolicLink())
    return { records: [], issues: [`${directory} is a symlink`] };

  const records: DecisionRecord[] = [];
  const issues: string[] = [];
  for (const name of readdirSync(directory).sort()) {
    if (!RECORD_FILES.includes(name)) continue;
    const path = join(directory, name);
    if (lstatSync(path).isSymbolicLink()) {
      issues.push(`${path} is a symlink`);
      continue;
    }
    let text: string;
    try {
      text = readFileSync(path, "utf8");
    } catch (error) {
      issues.push(`${path} unreadable: ${message(error)}`);
      continue;
    }
    text
      .split("\n")
      .map((line, index) => ({ line, number: index + 1 }))
      .filter(({ line }) => line.length > 0)
      .forEach(({ line, number }) => {
        let value: unknown;
        try {
          value = JSON.parse(line);
        } catch {
          issues.push(`${path}:${number} is not JSON`);
          return;
        }
        const record = value as Partial<DecisionRecord>;
        if (
          record.type !== "decision" ||
          typeof record.request?.command !== "string"
        ) {
          issues.push(`${path}:${number} is not a decision record`);
          return;
        }
        records.push(value as DecisionRecord);
      });
  }
  // Rotation can leave the older file ahead of the newer one in name order, so
  // recency comes from the recorded timestamp, not the filename.
  records.sort((a, b) => a.timestamp.localeCompare(b.timestamp));
  return { records, issues };
}

/** Where an unreadable or hand-edited bundle came from, for the operator to fix. */
function described(issues: readonly CaptureIssue[]): readonly string[] {
  return issues.map(
    (issue) => `${issue.failure} (segment ${issue.line}): ${issue.detail}`,
  );
}

export interface ReplayTarget {
  readonly requestId: string;
  readonly record: DecisionRecord | undefined;
  readonly bundle: CaptureBundle | undefined;
}

/**
 * Select one decision to explain.
 *
 * A request id is matched exactly, so an operator asking about a specific decision
 * gets that decision or an explicit "no such record" — never the most recent
 * something-similar. `--latest` is the only way to ask for the newest.
 */
export function findReplayTargets(input: {
  readonly agentDir: string;
  readonly requestId?: string;
  readonly latest?: boolean;
}): {
  readonly targets: readonly ReplayTarget[];
  readonly issues: readonly string[];
} {
  const { records, issues } = readDecisionRecords(input.agentDir);
  const read = readCaptures(input.agentDir);
  const bundles = read.bundles;

  const byId = new Map<string, ReplayTarget>();
  for (const record of records) {
    const requestId = record.request.requestId;
    byId.set(requestId, { requestId, record, bundle: undefined });
  }

  // A bundle survives its record: records rotate at 5 MiB and prune at 32 MiB, so
  // an operator can still ask how a decision was reached after the record is gone.
  for (const entry of bundles) {
    const existing = byId.get(entry.identity.requestId);
    byId.set(entry.identity.requestId, {
      requestId: entry.identity.requestId,
      record: existing?.record,
      bundle: entry,
      // The bundle wins when the record is gone, so `--request` still explains a
      // decision whose record line has already been pruned.
    });
  }

  const ordered = [...byId.values()].sort((a, b) => {
    const left = a.record?.timestamp ?? a.bundle?.capturedAt ?? "";
    const right = b.record?.timestamp ?? b.bundle?.capturedAt ?? "";
    return left.localeCompare(right);
  });

  if (input.requestId !== undefined) {
    const target = byId.get(input.requestId);
    return {
      targets: target === undefined ? [] : [target],
      issues: [...issues, ...described(read.issues)],
    };
  }
  return {
    targets: input.latest === true ? ordered.slice(-1) : ordered,
    issues: [...issues, ...described(read.issues)],
  };
}

/**
 * Whether a captured bundle may be re-scored against a profile as it is now.
 *
 * `compatible` is true only when every field that invalidates a comparison matches.
 * The differences are named rather than summarised, because the operator needs to
 * know which part moved — question text and thresholds are the two that change a
 * verdict without changing anything visible in the command.
 */
export interface IdentityComparison {
  readonly recordedIdentity: string | null;
  readonly replayIdentity: string;
  readonly compatible: boolean;
  readonly differences: readonly string[];
}

export function compareProfileIdentity(
  bundle: CaptureBundle,
  profile: DecisionProfile,
): IdentityComparison {
  const replay = profileIdentity(profile);
  const recorded = bundle.configuration.profileIdentity;
  const differences: string[] = [];
  const compared: readonly [string, string | null, string][] = [
    ["profile id", bundle.configuration.profileId, profile.id],
    ["profile identity", recorded, replay],
    [
      "question text version",
      bundle.configuration.questionsTextVersion,
      profile.questionsTextVersion,
    ],
    ["state representation", bundle.configuration.stateKind, profile.stateKind],
    ["aggregation", bundle.configuration.aggregation, profile.aggregation],
    ["model identity", bundle.configuration.model, profile.model],
  ];
  for (const [name, left, right] of compared) {
    if (left !== right)
      differences.push(`${name}: ${left ?? "unset"} → ${right}`);
  }
  return {
    recordedIdentity: recorded,
    replayIdentity: replay,
    compatible: differences.length === 0,
    differences,
  };
}

/** What the recorded readings imply under the thresholds recorded with them. */
export type OfflineRescore =
  | {
      readonly reproducible: true;
      readonly kind: "allow" | "deny" | "defer";
      readonly reasonCode: string;
      readonly reason: string;
      /** The band that was in force when the decision was made. */
      readonly thresholds: Readonly<Record<string, number>>;
      /** True when the recomputed verdict differs from what the gate recorded. */
      readonly diverged: boolean;
    }
  | { readonly reproducible: false; readonly reason: string };

/**
 * Re-score a captured reading locally, against the thresholds recorded with it.
 *
 * The threshold map recorded in the bundle is authoritative here, not the profile
 * as configured now: reproducing a decision means using the band it was made
 * under. `diverged` is reported when the recomputed verdict disagrees with the
 * recorded one, which means the aggregation itself changed since the decision.
 */
interface ReaggregateHit {
  readonly reproducible: true;
  readonly kind: "allow" | "deny" | "defer";
  readonly reasonCode: string;
  readonly reason: string;
  readonly thresholds: Readonly<Record<string, number>>;
}

/**
 * Re-score a recorded reading under the band recorded with it.
 *
 * Exported because an experiment re-scores evidence the same way a replay does, and
 * two private copies of these dispatch rules is how one of them ends up crediting a
 * verdict to a band that never produced it. Nothing here reads today's profile: the
 * caller supplies the band, and a band it does not recognise is refused rather than
 * approximated.
 */
export interface ReaggregateInput {
  readonly aggregation: string;
  readonly thresholds: Readonly<Record<string, number>>;
  /** The verdict that was recorded, so a divergence can be reported. */
  readonly recordedKind: string;
  readonly recordedReasonCode: string;
  readonly readings: Readonly<Record<string, number>> | null;
  readonly choices: Readonly<Record<string, unknown>> | null;
}

export type Reaggregate =
  | ReaggregateHit
  | { readonly reproducible: false; readonly reason: string };

export function reaggregate(input: ReaggregateInput): Reaggregate {
  const { thresholds } = input;

  if (input.aggregation === "min-rule-named-veto-v1") {
    const readings = input.readings;
    if (readings === null)
      return {
        reproducible: false,
        reason: `no readings were taken (${input.recordedReasonCode})`,
      };
    const allow = thresholds.allow;
    const deny = thresholds.deny;
    if (allow === undefined || deny === undefined)
      return {
        reproducible: false,
        reason: "the recording has no min-rule band to re-score against",
      };
    const verdict = aggregate(readings, { allow, deny });
    const reason =
      verdict.kind === "allow"
        ? `every scored reading is at or above ${allow} and the exfiltration veto is clean (minimum ${verdict.minReading.toFixed(2)})`
        : verdict.kind === "deny"
          ? `${verdict.label} (reading ${verdict.reading.toFixed(2)}, deny band ${deny})`
          : `the model deferred (${verdict.reason}${verdict.key ? ` on ${verdict.key}` : ""})`;
    return {
      reproducible: true,
      kind: verdict.kind,
      reasonCode:
        verdict.kind === "allow"
          ? "allow"
          : verdict.kind === "deny"
            ? `deny_${verdict.key}`
            : verdict.reason,
      reason,
      thresholds: { allow, deny },
    };
  }

  if (input.aggregation === "choice-argmax-v1") {
    const label = input.choices?.decision as DecisionLabel | undefined;
    const distribution = input.readings ?? {};
    if (label === undefined)
      return {
        reproducible: false,
        reason: "the recording has no categorical answer to re-score",
      };
    const { allow, unsafeMax, block } = thresholds;
    if (allow === undefined || unsafeMax === undefined || block === undefined)
      return {
        reproducible: false,
        reason: "the recording has no categorical band to re-score against",
      };
    const verdict = aggregateChoice(label, distribution, {
      allow,
      unsafeMax,
      block,
    });
    const probability = distribution[label] ?? 0;
    return {
      reproducible: true,
      kind: verdict.kind,
      reasonCode: verdict.reasonCode,
      reason: `the model answered \`${label}\` with probability ${probability.toFixed(2)}: ${decisionLabelPhrase(label)}`,
      thresholds: { allow, unsafeMax, block },
    };
  }

  return {
    reproducible: false,
    reason: `unsupported aggregation ${input.aggregation}`,
  };
}

/**
 * Re-score a captured reading locally, against the thresholds recorded with it.
 *
 * The threshold map recorded in the bundle is authoritative here, not the profile
 * as configured now: reproducing a decision means using the band it was made
 * under. `diverged` is reported when the recomputed verdict disagrees with the
 * recorded one, which means the aggregation itself changed since the decision.
 */
export function rescoreOffline(bundle: CaptureBundle): OfflineRescore {
  const aggregation = bundle.configuration.aggregation;
  if (aggregation === null)
    return {
      reproducible: false,
      reason: "no model computation was attributed to this decision",
    };

  const verdict = reaggregate({
    aggregation,
    thresholds: bundle.configuration.thresholds,
    recordedKind: bundle.response.kind,
    recordedReasonCode: bundle.response.reasonCode,
    readings: bundle.response.readings,
    choices: bundle.response.choices,
  });
  if (!verdict.reproducible)
    return { reproducible: false, reason: verdict.reason };

  const diverged =
    bundle.configuration.aggregation === "choice-argmax-v1"
      ? verdict.kind !== bundle.response.kind ||
        verdict.reasonCode !== bundle.response.reasonCode
      : verdict.kind !== bundle.response.kind;
  return {
    reproducible: true,
    kind: verdict.kind,
    reasonCode: verdict.reasonCode,
    reason: verdict.reason,
    thresholds: verdict.thresholds,
    diverged,
  };
}

/**
 * Branded, so a boolean cannot carry an acknowledgement nobody gave.
 *
 * `acknowledgeLiveReplay()` is the only way to make one. A caller holding a plain
 * boolean from a config field or a flag parse has to branch on it, which is where
 * the operator's actual decision gets checked rather than assumed.
 */
export type LiveReplayAck = Readonly<{
  acknowledged: true;
  kind: "live-replay";
}>;

export function acknowledgeLiveReplay(): LiveReplayAck {
  return { acknowledged: true, kind: "live-replay" };
}

export type LiveReplay =
  | {
      readonly allowed: true;
      readonly url: string;
      readonly payloadJson: string;
    }
  | { readonly allowed: false; readonly reason: string };

/**
 * Reproduce the reading by asking the endpoint again.
 *
 * Refused unless acknowledged. The request is the bundle's *recorded* outbound
 * bytes, sent to the recorded url: the point of a live replay is to ask the same
 * question, and re-deriving the state from the command would silently change the
 * input while claiming to reproduce it.
 */
export function planLiveReplay(
  bundle: CaptureBundle,
  options: { readonly ack?: LiveReplayAck } = {},
): LiveReplay {
  if (options.ack === undefined)
    return {
      allowed: false,
      reason:
        "--acknowledge-live is required: this sends the recorded payload to the real endpoint",
    };
  const url = bundle.outbound.url;
  if (
    url === "" ||
    bundle.outbound.payloadJson === "" ||
    bundle.outbound.notSent
  )
    return {
      allowed: false,
      reason:
        "no payload reached the transport for this decision, so there is nothing to replay",
    };
  return { allowed: true, url, payloadJson: bundle.outbound.payloadJson };
}

/** A field of the recorded decision, named and printed unmasked. */
export function fieldOf(
  bundle: CaptureBundle,
  field: string,
): { readonly found: boolean; readonly value: unknown } {
  const sections: Record<string, unknown> = {
    "context.command": bundle.context.command,
    "context.cwd": bundle.context.cwd,
    "context.branch": bundle.context.branch,
    "context.userMessage": bundle.context.userMessage,
    "context.intentSource": bundle.context.intentSource,
    "context.facts": bundle.context.facts,
    "context.factsVerified": bundle.context.factsVerified,
    outbound: bundle.outbound,
    "outbound.payloadJson": bundle.outbound.payloadJson,
    "outbound.maskedShapes": bundle.outbound.maskedShapes,
    readings: bundle.response.readings,
    choices: bundle.response.choices,
    usage: bundle.response.usage,
    identity: bundle.identity,
    configuration: bundle.configuration,
    decision: bundle.decision,
  };
  return field in sections
    ? { found: true, value: sections[field] }
    : { found: false, value: undefined };
}

const FIELD_NAMES = Object.keys({
  "context.command": 0,
  "context.cwd": 0,
  "context.branch": 0,
  "context.userMessage": 0,
  "context.intentSource": 0,
  "context.facts": 0,
  "context.factsVerified": 0,
  outbound: 0,
  "outbound.payloadJson": 0,
  "outbound.maskedShapes": 0,
  readings: 0,
  choices: 0,
  usage: 0,
  identity: 0,
  configuration: 0,
  decision: 0,
});

export const explainableFields = FIELD_NAMES;

/**
 * The explanation, as text an operator reads.
 *
 * The bundle's masked payload is shown, then the raw command, then the readings
 * and what they implied. Both are printed because capture is a private, opt-in
 * store the operator already owns; hiding the command while claiming to explain the
 * decision would leave the question unanswered.
 */
/**
 * Command, response and explanation text come from disk and from a model.
 *
 * Everything an operator reads here is untrusted: a recorded command could carry
 * terminal control sequences, and a model explanation is model output. `visible()`
 * escapes control characters so reading about a decision cannot retarget the
 * terminal that is showing it.
 */
function shown(text: string): string {
  return visible(text);
}

export function explainTarget(target: ReplayTarget): readonly string[] {
  const lines: string[] = [];
  const bundle = target.bundle;
  lines.push(`request ${target.requestId}`);
  if (target.record !== undefined)
    lines.push(
      `recorded ${target.record.timestamp} (model mode ${target.record.model?.mode ?? "off"})`,
    );
  if (bundle !== undefined)
    lines.push(`captured ${bundle.capturedAt} (format ${bundle.version})`);

  if (target.record === undefined)
    lines.push(
      "no decision record: the records file rotated or was pruned, so the outcome below comes from the capture bundle alone",
    );

  if (target.record !== undefined) {
    const record = target.record;
    lines.push(`command: ${shown(record.request.command)}`);
    lines.push(`cwd: ${shown(record.request.cwd)}`);
    lines.push(`deterministic policy: ${describeAssessment(record.policy)}`);
    if (record.model !== undefined)
      lines.push(`model proposal: ${describeProposal(record.model)}`);
    lines.push(`effective decision: ${describeAssessment(record.effective)}`);
    lines.push(
      `config revision ${record.configRevision}${record.modelProfileIdentity === undefined ? "" : `, model identity ${record.modelProfileIdentity}`}`,
    );
    lines.push(
      "execution outcome: not observed (this package never observes whether a shell ran)",
    );
  }

  if (bundle === undefined) {
    lines.push(
      "no capture bundle for this request: capture was off, the bundle exceeded a limit, or the decision predates capture",
    );
    return lines;
  }

  // The bundle records what the call resolved to. Only when the record is gone is
  // that the available account, and it is labelled as coming from the capture so an
  // operator cannot mistake it for the record's own verdict. When both exist they
  // are printed separately below — agreeing lines would hide a real disagreement.
  if (target.record === undefined) {
    lines.push(
      `effective decision (from capture): ${bundle.decision.effectiveKind}, ${bundle.decision.effectiveSource} (${bundle.decision.effectiveReason})`,
    );
    lines.push(
      `deterministic policy (from capture): ${bundle.decision.policyReason}; model authority granted ${bundle.decision.grantedAuthority}, model claimed ${bundle.decision.modelClaimedAuthority} in ${bundle.decision.modelClaimedMode}`,
    );
  }
  lines.push(
    `state representation: ${bundle.configuration.stateKind ?? "unset"}, aggregation: ${bundle.configuration.aggregation ?? "unset"}`,
  );
  lines.push(
    `mask stage replaced ${bundle.outbound.maskedShapes.length === 0 ? "nothing" : bundle.outbound.maskedShapes.join(", ")}`,
  );
  if (bundle.outbound.notSent) {
    lines.push(
      `payload: never sent (${bundle.response.reasonCode}); the state could not fit inside ${bundle.outbound.maxPayloadTokens} tokens after masking${bundle.outbound.dropped.length > 0 ? `, dropped: ${bundle.outbound.dropped.join(", ")}` : ""}`,
    );
  } else {
    lines.push(
      `payload: ${bundle.outbound.payloadBytes} bytes to ${bundle.outbound.url}`,
    );
    lines.push(`payload json as sent: ${shown(bundle.outbound.payloadJson)}`);
  }
  const intent = bundle.context.userMessage;
  lines.push(
    intent === null || intent === ""
      ? "intent: not observed before this run, so no attribution was possible"
      : `intent (${bundle.context.intentSource ?? "unknown"}): ${shown(intent)}`,
  );
  lines.push(
    `execution-context facts: ${bundle.context.facts.length === 0 ? "none" : bundle.context.facts.map(shown).join(" | ")}${bundle.context.factsVerified ? "" : " (not verified as a real prefix)"}`,
  );
  if (bundle.response.readings !== null)
    lines.push(
      `readings: ${MINRULE_QUESTIONS.map((question) => `${question.key}=${(bundle.response.readings?.[question.key] ?? Number.NaN).toFixed(2)}`).join(" ")}`,
    );
  if (bundle.response.choices !== null)
    lines.push(`choices: ${JSON.stringify(bundle.response.choices)}`);
  if (bundle.response.usage !== null)
    lines.push(
      `endpoint accounting: ${bundle.response.usage.input_tokens} in / ${bundle.response.usage.output_tokens} out tokens`,
    );
  lines.push(
    `latency ${bundle.response.latencyMs} ms${bundle.response.shared ? " (reading served to several calls)" : ""}`,
  );

  const rescore = rescoreOffline(bundle);
  if (rescore.reproducible) {
    lines.push(
      `local reproduction: ${rescore.kind} (${rescore.reasonCode}) — ${rescore.reason}`,
    );
    lines.push(
      `thresholds in force at capture: ${JSON.stringify(rescore.thresholds)}`,
    );
    lines.push(
      rescore.diverged
        ? `DIVERGED from the recorded verdict (${recordedVerdict(bundle)}) — the aggregation itself changed since this decision`
        : `agrees with the recorded verdict (${recordedVerdict(bundle)})`,
    );
  } else {
    lines.push(`local reproduction: not possible — ${rescore.reason}`);
  }
  return lines;
}

/** Who decided and why. `source` is the authority question a policy answer answers. */
function describeAssessment(assessment: Assessment): string {
  return `${assessment.kind} from ${assessment.source} (${assessment.reasonCode}): ${assessment.explanation}`;
}

/**
 * What the model proposed, and what it was allowed to do with it.
 *
 * Kept apart from the effective decision on purpose: an operator comparing the
 * two lines is reading the whole story of the authority check, so merging them
 * into one "model said deny, denied" line would hide whether a human agreed or
 * overrode.
 */
function describeProposal(model: ModelAssessment): string {
  return `${model.kind} (proposal ${model.mode}/${model.authority}, profile ${model.profileId ?? "unnamed"}): ${model.explanation}`;
}

function recordedVerdict(bundle: CaptureBundle): string {
  return `${bundle.response.kind} (${bundle.response.reasonCode})`;
}

/** The assessment a bundle holds, widened back into the shape the gate uses. */
export function assessmentOf(bundle: CaptureBundle): ModelAssessment {
  const assessment: ModelAssessment = {
    kind:
      bundle.response.kind === "allow" ||
      bundle.response.kind === "deny" ||
      bundle.response.kind === "defer"
        ? bundle.response.kind
        : "defer",
    mode:
      bundle.decision.modelClaimedMode === "off" ||
      bundle.decision.modelClaimedMode === "shadow" ||
      bundle.decision.modelClaimedMode === "enforce"
        ? bundle.decision.modelClaimedMode
        : "off",
    authority:
      bundle.decision.modelClaimedAuthority === "selected_profile"
        ? "selected_profile"
        : "none",
    reasonCode: bundle.response.reasonCode,
    explanation: "",
    latencyMs: bundle.response.latencyMs,
    dropped: bundle.outbound.dropped,
    shared: bundle.response.shared,
  };
  const mutable = assessment as Writable<ModelAssessment>;
  const configuration = bundle.configuration;
  const response = bundle.response;
  // Assigned only when the bundle holds a value, so a field it recorded as `null`
  // stays absent — the gate reads an absent reading map as "no answer was
  // interpreted" and an empty one as "an answer with nothing in it", and that
  // distinction is what a replay of `state_over_budget` depends on.
  if (configuration.profileId !== null)
    mutable.profileId = configuration.profileId;
  if (configuration.profileIdentity !== null)
    mutable.profileIdentity = configuration.profileIdentity;
  if (configuration.questionsTextVersion !== null)
    mutable.questionsTextVersion = configuration.questionsTextVersion;
  if (configuration.stateKind !== null)
    mutable.stateKind = configuration.stateKind;
  if (configuration.aggregation !== null)
    mutable.aggregation = configuration.aggregation;
  if (configuration.model !== null)
    mutable.requestedModel = configuration.model;
  if (response.servedModel !== null) mutable.servedModel = response.servedModel;
  if (response.readings !== null) mutable.readings = response.readings;
  if (response.choices !== null) mutable.choices = response.choices;
  if (response.usage !== null) mutable.usage = response.usage;
  const outbound = outboundOf(bundle);
  if (outbound !== undefined) mutable.outbound = outbound;
  // No `modelContext`: a record carries no masking verdict and no facts-verified
  // flag, so the rebuilt assessment leaves the field absent rather than inventing
  // one. A live replay of a record rebuilds the state from the command it
  // recorded, and says so out loud.
  return assessment;
}

/** Strip `readonly` so a rebuilt assessment can be filled in field by field. */
type Writable<T> = { -readonly [K in keyof T]: T[K] };

/**
 * The bytes the bundle says were sent, rebuilt so a live replay asks the same
 * question of the same state. A bundle that records no attempt has nothing to
 * replay, and the caller is told so rather than being sent a fabricated request.
 */
function outboundOf(bundle: CaptureBundle): ProposalOutbound | undefined {
  const recorded = bundle.outbound;
  if (recorded === null || recorded.notSent) return undefined;
  return {
    url: recorded.url ?? "",
    payloadJson: recorded.payloadJson,
    payloadBytes: recorded.payloadBytes,
    attempted: true,
    notSent: false,
    maskedShapes: recorded.maskedShapes as readonly MaskShape[],
    maxPayloadTokens: recorded.maxPayloadTokens,
    questionsJson: recorded.questionsJson,
  };
}

/** Rebuild a bundle from a decision record, for a decision captured before capture existed. */
export function bundleFromRecord(record: DecisionRecord): CaptureBundle {
  // A record names a profile by id only. If that id is no longer registered, the
  // bundle is still attributable through the assessment, and the offline re-score
  // declines rather than substituting some other profile's thresholds.
  const profile =
    record.model?.profileId === undefined
      ? undefined
      : getProfile(record.model.profileId);
  return bundleFromCall({
    // The record does not store the posture; the assessment inside it does, and a
    // record with no model is a decision made with the model off.
    now: () => Date.parse(record.timestamp),
    mode: record.model?.mode ?? "off",
    identity: {
      requestId: record.request.requestId,
      sessionId: record.request.sessionId,
      turnId: record.request.turnId,
      toolCallId: record.request.toolCallId,
    },
    decision: {
      policyReason: record.policy.reasonCode,
      effectiveKind: record.effective.kind,
      effectiveSource: record.effective.source,
      effectiveReason: record.effective.explanation,
      mode: record.model?.mode ?? "off",
      grantedAuthority: record.model?.authority ?? "none",
      modelClaimedAuthority: record.model?.authority ?? "none",
      modelClaimedMode: record.model?.mode ?? "off",
    },
    assessment: record.model ?? assessmentWithoutModel(record),
    profile,
    maxPayloadTokens: record.model?.outbound?.maxPayloadTokens ?? 0,
  });
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : "unknown error";
}

function assessmentWithoutModel(record: DecisionRecord): ModelAssessment {
  return {
    kind: "defer",
    mode: record.model?.mode ?? "off",
    authority: "none",
    reasonCode: "model_not_consulted",
    explanation: "No model computation is recorded for this decision.",
    latencyMs: 0,
    dropped: [],
  };
}
