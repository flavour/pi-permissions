/**
 * Repeatable experiments over derived scenarios, immutable run manifests, and
 * run-to-run drift comparison.
 *
 * M4b explains one recorded decision. M4c answers the next question: "would this
 * call have been treated differently under another profile, or under other context?"
 * An **experiment** takes one recorded decision, runs N derived variants offline or
 * (only where explicitly consented per variant and per endpoint) live, and writes an
 * immutable manifest capturing exact transmitted payloads, validated evidence,
 * operational failures, latency, profile/model identities, and unavailable server
 * build metadata.
 *
 * Rules enforced here:
 *
 * - **Offline is the default, and it contacts nothing.** Re-aggregation uses the
 *   scenario's pinned contract and the base's recorded reading only when the model
 *   input, question set, state kind, and model identity still match.
 * - **Live contact is per-variant consent tied to one endpoint.** Consent for one
 *   scenario at one URL never authorizes another scenario or endpoint, basic-auth
 *   URLs are rejected, zero automatic retries are performed, and bounded concurrency,
 *   breaker state, and cancellation propagate across the run.
 * - **Nothing is averaged away.** Refusals, failures, and cancellations keep their
 *   distinct reason codes and stay excluded from verdict denominators.
 * - **No authority.** Experiments never inherit production enforce authority, never
 *   write production configuration, and never execute candidate commands.
 * - **Drift is explicit.** Comparing two manifests separates server/profile/state
 *   changes from repeated-run variance and labels live runs with unavailable build
 *   metadata as only `partially_comparable`.
 */

import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { visible } from "./ask.js";
import {
  type CaptureBundle,
  type CapturedBundle,
  findCapture,
} from "./capture.js";
import { DEFAULT_MODEL_TIMEOUT_MS } from "./config.js";
import { CircuitBreaker } from "./decisions/breaker.js";
import { EndpointLimiter } from "./decisions/limiter.js";
import { canonical, getProfile } from "./decisions/profile.js";
import {
  createModelJudge,
  type ModelCallInput,
  type ModelJudge,
  type ModelProposal,
} from "./decisions/propose.js";
import {
  EndpointError,
  type Transport,
  type Usage,
} from "./decisions/systemone.js";
import {
  ensurePrivateDirectory,
  type PrivateStoreFailure,
  writePrivateFile,
} from "./private-store.js";
import { reaggregate } from "./replay.js";
import {
  artifactText,
  readScenarios,
  recordedReadingApplies,
  type Scenario,
  type StoredScenario,
  scenariosMatching,
} from "./scenario.js";
import {
  modelIdentityString,
  nullableString,
  numberMap,
  payloadBudget,
  profileIdentityString,
  type Schema,
  schemaIssues,
  tokenUsage,
  versionString,
} from "./schema.js";

export const EXPERIMENT_VERSION = "pi-permissions-experiment-run/1";
export const MANIFESTS_DIRECTORY = "pi-permissions-experiments";
export const DEFAULT_MAX_MANIFEST_BYTES = 262_144;

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function validateEndpointUrl(baseUrl: string): string | undefined {
  if (/\/\/[^/@]*@/.test(baseUrl))
    return "basic-auth URLs are rejected; supply credentials via MODEL_API_KEY / apiKey header instead";
  let parsed: URL;
  try {
    parsed = new URL(baseUrl);
  } catch {
    return `${baseUrl} is not a valid endpoint URL`;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:")
    return `unsupported endpoint protocol ${parsed.protocol}; expected http: or https:`;
  return undefined;
}

/**
 * What a live variant will send, printed before anything crosses the wire.
 *
 * Produced separately from execution so an operator can inspect the exact raw
 * private context and endpoint target before granting `--acknowledge-live`.
 */
export interface LiveVariantPlan {
  readonly scenarioId: string;
  readonly baseUrl: string;
  readonly profileId: string;
  readonly model: string;
  readonly maxPayloadTokens: number;
  readonly floors: "gate" | "measurement";
  readonly lines: readonly string[];
}

/** The acknowledgement `--acknowledge-live` carries. Constructed only from that flag. */
export type LiveExperimentAck = Readonly<{
  acknowledged: true;
  kind: "live-experiment";
}>;

export function acknowledgeLiveExperiment(): LiveExperimentAck {
  return { acknowledged: true, kind: "live-experiment" };
}

/**
 * Consent to contact an endpoint, tied to one scenario at one URL.
 *
 * Consent for one scenario or endpoint never covers another variant or URL.
 */
export interface LiveConsent {
  readonly scenarioId: string;
  readonly baseUrl: string;
  readonly ack: LiveExperimentAck;
}

export type LiveVariant =
  | {
      readonly allowed: true;
      readonly plan: LiveVariantPlan;
      readonly consent: LiveConsent;
    }
  | {
      readonly allowed: false;
      readonly reason: string;
      readonly plan?: LiveVariantPlan;
    };

/** Describe what a live variant would send without issuing consent. */
export function describeLiveVariant(
  scenario: Scenario,
  options: {
    readonly baseUrl: string;
    readonly timeoutMs?: number;
  },
): LiveVariantPlan {
  const timeoutMs = options.timeoutMs ?? DEFAULT_MODEL_TIMEOUT_MS;
  return {
    scenarioId: scenario.scenarioId,
    baseUrl: options.baseUrl,
    profileId: scenario.contract.profileId,
    model: scenario.contract.model,
    maxPayloadTokens: scenario.contract.maxPayloadTokens,
    floors: scenario.contract.floors,
    lines: [
      `live run for scenario ${scenario.scenarioId.slice(0, 12)} (${scenario.contract.profileId})`,
      `endpoint ${visible(options.baseUrl)}; the scenario pins model ${visible(scenario.contract.model)}, and an endpoint that answers as anything else is refused`,
      `payload budget ${scenario.contract.maxPayloadTokens} tokens, floors ${scenario.contract.floors}, timeout ${timeoutMs} ms, retries 0`,
      `command (secret shapes masked outbound): ${visible(scenario.call.command)}`,
      `cwd: ${visible(scenario.call.cwd)}${scenario.call.branch === null ? "" : `, branch: ${visible(scenario.call.branch)}`}`,
      `intent (${scenario.call.intentSource ?? "none"}): ${visible(scenario.call.userMessage ?? "(none)")}`,
      `facts (${scenario.call.factsVerified ? "verified" : "unverified"}): ${visible(scenario.call.facts.join(" | ") || "(none)")}`,
      "this sends private scenario context derived from a raw capture artifact. Explicit consent is required before anything crosses the network.",
      "the answer is a proposal about text. It grants no permission, writes no configuration, and executes no command.",
    ],
  };
}

/**
 * Describe a live variant, and issue its consent if the caller holds an acknowledgement.
 */
export function planLiveExperiment(
  scenario: Scenario,
  options: {
    readonly baseUrl: string;
    readonly timeoutMs?: number;
    readonly ack?: LiveExperimentAck;
  },
): LiveVariant {
  const urlProblem = validateEndpointUrl(options.baseUrl);
  if (urlProblem !== undefined)
    return {
      allowed: false,
      reason: urlProblem,
    };

  const plan = describeLiveVariant(scenario, options);
  if (options.ack === undefined)
    return {
      allowed: false,
      reason: `--acknowledge-live is required: scenario ${scenario.scenarioId.slice(0, 12)} sends private context to ${options.baseUrl}`,
      plan,
    };

  return {
    allowed: true,
    plan,
    consent: {
      scenarioId: plan.scenarioId,
      baseUrl: plan.baseUrl,
      ack: options.ack,
    },
  };
}

export type VariantRefusal =
  | "consent_required"
  | "invalid_endpoint"
  | "recorded_unavailable"
  | "no_recorded_reading"
  | "irreproducible_aggregation"
  | "unknown_profile"
  | "served_model_mismatch"
  | "endpoint_unreachable"
  | "endpoint_timeout"
  | "breaker_open"
  | "probe_in_flight"
  | "queue_full"
  | "queue_wait"
  | "cancelled"
  | "not_sent"
  | "endpoint_failure"
  | "scenario_missing"
  | "scenario_changed";

export type ExperimentFailure =
  | "no_recorded_decision"
  | "scenario_not_found"
  | "ambiguous_scenario"
  | "foreign_base"
  | "no_variants"
  | "duplicate_variant"
  | "manifest_over_limit"
  | "already_exists"
  | "symlink_refused"
  | "not_a_file"
  | "unreadable"
  | "unwritable"
  | "malformed_manifest"
  | "unsupported_version"
  | "tampered";

export interface ExperimentIssue {
  readonly failure: ExperimentFailure;
  readonly detail: string;
}

export type ExperimentResult<T> =
  | { ok: true; value: T }
  | { ok: false; failure: ExperimentFailure; detail: string };

const refuse = <T = never>(
  failure: ExperimentFailure,
  detail: string,
): ExperimentResult<T> => ({ ok: false, failure, detail });

/** What one variant concluded, or why it did not. */
export type VariantOutcome =
  | {
      readonly state: "scored";
      /** `recorded` re-scores kept evidence; `live` contacted an endpoint. */
      readonly origin: "recorded" | "live";
      readonly kind: "allow" | "deny" | "defer";
      readonly reasonCode: string;
      readonly reason: string;
      readonly readings: Readonly<Record<string, number>> | null;
      readonly choices: Readonly<Record<string, string>> | null;
      /** Exact masked wire payload bytes transmitted (or recorded). Null if absent. */
      readonly payloadJson: string | null;
      readonly payloadHash: string | null;
      readonly maskedShapes?: readonly string[];
      readonly usage?: Usage;
      readonly latencyMs?: number;
      readonly servedModel?: string;
      /** Server/build metadata is unavailable from this endpoint and never fabricated. */
      readonly serverBuildMetadata: null;
      /** Context fields the payload budget dropped before the endpoint saw them. */
      readonly dropped?: readonly string[];
    }
  | {
      readonly state: "refused";
      readonly reasonCode: VariantRefusal;
      readonly reason: string;
    }
  | {
      readonly state: "failed";
      readonly reasonCode: VariantRefusal;
      readonly reason: string;
      readonly attempted: boolean;
      readonly payloadJson: string | null;
      readonly payloadHash: string | null;
      readonly latencyMs?: number;
      readonly serverBuildMetadata: null;
    };

export interface VariantOverride {
  readonly field: string;
  readonly before: string;
  readonly after: string;
  readonly affectsInput: boolean;
  readonly affectsContract: boolean;
  readonly authored: boolean;
}

/** What ran, and what it produced. Written down in full, because it is the evidence. */
export interface VariantRecord {
  readonly scenarioId: string;
  readonly profileId: string;
  readonly profileIdentity: string;
  readonly questionsTextVersion: string;
  readonly stateKind: string;
  readonly aggregation: string;
  readonly model: string;
  readonly thresholds: Readonly<Record<string, number>>;
  readonly maxPayloadTokens: number;
  readonly floors: "gate" | "measurement";
  readonly note: string | null;
  readonly overrides: readonly VariantOverride[];
  readonly assumptions: readonly string[];
  readonly base: {
    readonly requestId: string | null;
    readonly parentScenarioId: string | null;
    readonly baseHash: string | null;
  };
  readonly outcome: VariantOutcome;
}

export interface ExperimentBase {
  readonly requestId: string;
  readonly capturedAt: string;
  /** Content hash of the capture bundle, so a manifest names the evidence it used. */
  readonly bundleHash: string;
  readonly command: string;
  /** Where the recorded reading came from. A live run may differ, and says so. */
  readonly recordedEndpointUrl: string | null;
}

export interface ExperimentEndpoint {
  readonly baseUrl: string | null;
  readonly timeoutMs: number;
  /** Whether a key was supplied. Its value never appears in an artifact. */
  readonly apiKey: "supplied" | "absent";
  readonly servedModels: readonly string[];
  /** Explicit record that endpoint build/runtime metadata cannot be verified. */
  readonly serverBuildMetadata: null;
}

export interface VariantSummary {
  readonly profileId: string;
  readonly profileIdentity: string;
  readonly aggregation: string;
  readonly model: string;
  readonly thresholds: Readonly<Record<string, number>>;
  readonly compared: boolean;
  readonly reasons: readonly string[];
  readonly verdicts: number;
  readonly allow: number;
  readonly deny: number;
  readonly defer: number;
  readonly refused: number;
  readonly failed: number;
  /** Allows whose context was not verified: authored intent/facts, measurement floors, or a fresh live reading. */
  readonly allowedUnverified: number;
  readonly droppedContext: number;
  readonly recorded: number;
  readonly live: number;
}

export interface ExperimentManifest {
  readonly version: typeof EXPERIMENT_VERSION;
  /** Identity of the comparison, independent of when it ran. */
  readonly experimentIdentity: string;
  /** Content id of this artifact, including when it ran. */
  readonly runId: string;
  readonly createdAt: string;
  readonly base: ExperimentBase;
  readonly endpoint: ExperimentEndpoint;
  readonly consent: {
    readonly liveRequested: boolean;
    readonly variantsAcknowledged: number;
  };
  readonly variants: readonly VariantRecord[];
  readonly comparison: readonly VariantSummary[];
  readonly notes: readonly string[];
}

export interface StoredManifest extends ExperimentManifest {
  readonly path: string;
}

export interface ExperimentPlan {
  readonly base: ExperimentBase;
  readonly bundle: CapturedBundle;
  readonly variants: readonly StoredScenario[];
  readonly lines: readonly string[];
}

const nullableNumberMap = {
  type: "object",
  nullable: true,
  value: { type: "number" },
} as const satisfies Schema;

const nullableStringMap = {
  type: "object",
  nullable: true,
  value: { type: "string" },
} as const satisfies Schema;

const nullableHashString = {
  type: "string",
  nullable: true,
  pattern: "^[0-9a-f]{64}$",
} as const satisfies Schema;

const outcomeSchema = {
  type: "object",
  additionalProperties: false,
  required: ["state", "reasonCode", "reason"],
  properties: {
    state: { type: "string", enum: ["scored", "refused", "failed"] },
    origin: { type: "string", enum: ["recorded", "live"] },
    kind: { type: "string", enum: ["allow", "deny", "defer"] },
    reasonCode: { type: "string", minLength: 1, maxLength: 128 },
    reason: { type: "string", maxLength: 4000 },
    readings: nullableNumberMap,
    choices: nullableStringMap,
    payloadJson: nullableString,
    payloadHash: nullableHashString,
    maskedShapes: { type: "array", maxItems: 32, items: { type: "string" } },
    usage: tokenUsage,
    latencyMs: { type: "number", minimum: 0 },
    servedModel: modelIdentityString,
    serverBuildMetadata: nullableString,
    attempted: { type: "boolean" },
    dropped: { type: "array", maxItems: 32, items: { type: "string" } },
  },
} as const satisfies Schema;

const variantSchema = {
  type: "object",
  additionalProperties: false,
  required: [
    "scenarioId",
    "profileId",
    "profileIdentity",
    "questionsTextVersion",
    "stateKind",
    "aggregation",
    "model",
    "thresholds",
    "maxPayloadTokens",
    "floors",
    "note",
    "overrides",
    "assumptions",
    "base",
    "outcome",
  ],
  properties: {
    scenarioId: profileIdentityString,
    profileId: { type: "string", minLength: 1, maxLength: 64 },
    profileIdentity: profileIdentityString,
    questionsTextVersion: versionString,
    stateKind: { type: "string", minLength: 1, maxLength: 64 },
    aggregation: { type: "string", minLength: 1, maxLength: 64 },
    model: modelIdentityString,
    thresholds: numberMap,
    maxPayloadTokens: payloadBudget,
    floors: { type: "string", enum: ["gate", "measurement"] },
    note: nullableString,
    overrides: {
      type: "array",
      minItems: 1,
      maxItems: 8,
      items: {
        type: "object",
        additionalProperties: false,
        required: [
          "field",
          "before",
          "after",
          "affectsInput",
          "affectsContract",
          "authored",
        ],
        properties: {
          field: { type: "string", minLength: 1, maxLength: 32 },
          before: { type: "string" },
          after: { type: "string" },
          affectsInput: { type: "boolean" },
          affectsContract: { type: "boolean" },
          authored: { type: "boolean" },
        },
      },
    },
    assumptions: {
      type: "array",
      maxItems: 16,
      items: { type: "string", minLength: 1, maxLength: 1000 },
    },
    base: {
      type: "object",
      additionalProperties: false,
      required: ["requestId", "parentScenarioId", "baseHash"],
      properties: {
        requestId: nullableString,
        parentScenarioId: { type: "string", nullable: true, maxLength: 64 },
        baseHash: profileIdentityString,
      },
    },
    outcome: outcomeSchema,
  },
} as const satisfies Schema;

const summarySchema = {
  type: "object",
  additionalProperties: false,
  required: [
    "profileId",
    "profileIdentity",
    "aggregation",
    "model",
    "thresholds",
    "compared",
    "reasons",
    "verdicts",
    "allow",
    "deny",
    "defer",
    "refused",
    "failed",
    "allowedUnverified",
    "droppedContext",
    "recorded",
    "live",
  ],
  properties: {
    profileId: { type: "string", minLength: 1, maxLength: 64 },
    profileIdentity: profileIdentityString,
    aggregation: { type: "string", minLength: 1, maxLength: 64 },
    model: modelIdentityString,
    thresholds: numberMap,
    compared: { type: "boolean" },
    reasons: { type: "array", maxItems: 8, items: { type: "string" } },
    verdicts: { type: "integer", minimum: 0 },
    allow: { type: "integer", minimum: 0 },
    deny: { type: "integer", minimum: 0 },
    defer: { type: "integer", minimum: 0 },
    refused: { type: "integer", minimum: 0 },
    failed: { type: "integer", minimum: 0 },
    allowedUnverified: { type: "integer", minimum: 0 },
    droppedContext: { type: "integer", minimum: 0 },
    recorded: { type: "integer", minimum: 0 },
    live: { type: "integer", minimum: 0 },
  },
} as const satisfies Schema;

export const manifestSchema = {
  type: "object",
  additionalProperties: false,
  required: [
    "version",
    "experimentIdentity",
    "runId",
    "createdAt",
    "base",
    "endpoint",
    "consent",
    "variants",
    "comparison",
    "notes",
  ],
  properties: {
    version: { type: "string", const: EXPERIMENT_VERSION },
    experimentIdentity: profileIdentityString,
    runId: profileIdentityString,
    createdAt: { type: "string", minLength: 1 },
    base: {
      type: "object",
      additionalProperties: false,
      required: [
        "requestId",
        "capturedAt",
        "bundleHash",
        "command",
        "recordedEndpointUrl",
      ],
      properties: {
        requestId: { type: "string", minLength: 1 },
        capturedAt: { type: "string", minLength: 1 },
        bundleHash: profileIdentityString,
        command: { type: "string", maxLength: 81768 },
        recordedEndpointUrl: {
          type: "string",
          nullable: true,
          maxLength: 2048,
        },
      },
    },
    endpoint: {
      type: "object",
      additionalProperties: false,
      required: [
        "baseUrl",
        "timeoutMs",
        "apiKey",
        "servedModels",
        "serverBuildMetadata",
      ],
      properties: {
        baseUrl: { type: "string", nullable: true, maxLength: 2048 },
        timeoutMs: { type: "integer", minimum: 1, maximum: 120_000 },
        apiKey: { type: "string", enum: ["supplied", "absent"] },
        servedModels: {
          type: "array",
          maxItems: 8,
          items: modelIdentityString,
        },
        serverBuildMetadata: nullableString,
      },
    },
    consent: {
      type: "object",
      additionalProperties: false,
      required: ["liveRequested", "variantsAcknowledged"],
      properties: {
        liveRequested: { type: "boolean" },
        variantsAcknowledged: { type: "integer", minimum: 0 },
      },
    },
    variants: {
      type: "array",
      minItems: 1,
      maxItems: 64,
      items: variantSchema,
    },
    comparison: {
      type: "array",
      minItems: 1,
      maxItems: 64,
      items: summarySchema,
    },
    notes: {
      type: "array",
      maxItems: 16,
      items: { type: "string", maxLength: 1000 },
    },
  },
} as const satisfies Schema;

/**
 * Resolve a recorded decision and the scenarios to run against it.
 *
 * Every scenario must derive from the same recorded request. Exact ids and unique
 * prefixes are accepted; empty lists, duplicates, foreign bases, missing ids, and
 * ambiguous prefixes fail closed before anything runs.
 */
export function planExperiment(fields: {
  readonly agentDir: string;
  readonly requestId: string;
  readonly scenarioIds: readonly string[];
}): ExperimentResult<ExperimentPlan> {
  const { agentDir, requestId } = fields;
  if (fields.scenarioIds.length === 0)
    return refuse(
      "no_variants",
      "at least one scenario id is required to plan an experiment.",
    );

  const found = findCapture(agentDir, requestId);
  if (found.bundle === undefined)
    return refuse(
      "no_recorded_decision",
      `no capture bundle for request ${requestId}. ${
        found.read.issues.length === 0
          ? "Capture may be disabled: model.capture.enabled defaults to false, and an experiment needs the recorded evidence, not only the decision record."
          : `Reading capture reported: ${found.read.issues.map((issue) => issue.failure).join(", ")}.`
      }`,
    );

  const bundle = found.bundle;
  const read = readScenarios(agentDir);
  const variants: StoredScenario[] = [];
  const seen = new Set<string>();
  const problems: {
    readonly failure: ExperimentFailure;
    readonly detail: string;
  }[] = [];

  for (const id of fields.scenarioIds) {
    const matches = scenariosMatching(read, id);
    const exact = matches.filter((entry) => entry.scenarioId === id);
    const resolved =
      exact.length === 1
        ? exact[0]
        : matches.length === 1
          ? matches[0]
          : undefined;
    if (resolved !== undefined) {
      if (seen.has(resolved.scenarioId)) {
        problems.push({
          failure: "duplicate_variant",
          detail: `${resolved.scenarioId.slice(0, 12)} was named twice`,
        });
        continue;
      }
      seen.add(resolved.scenarioId);
      if (resolved.base.requestId !== bundle.identity.requestId) {
        problems.push({
          failure: "foreign_base",
          detail: `scenario ${resolved.scenarioId.slice(0, 12)} derives from request ${
            resolved.base.requestId ?? "(nothing recorded)"
          }, not ${bundle.identity.requestId}: it is a different call, so it is not a variant of this one`,
        });
        continue;
      }
      variants.push(resolved);
      continue;
    }
    if (matches.length === 0)
      problems.push({
        failure: "scenario_not_found",
        detail: `no scenario id starts with ${id}${
          read.scenarios.length === 0
            ? " and no scenarios are stored"
            : `; stored: ${read.scenarios
                .map((entry) => entry.scenarioId.slice(0, 12))
                .join(", ")}`
        }`,
      });
    else
      problems.push({
        failure: "ambiguous_scenario",
        detail: `${id} matches ${matches.length} scenarios (${matches
          .map((entry) => entry.scenarioId.slice(0, 12))
          .join(
            ", ",
          )}); choosing one silently would attribute a result to the wrong assumption`,
      });
  }

  if (problems.length > 0) {
    const priority: readonly ExperimentFailure[] = [
      "foreign_base",
      "duplicate_variant",
      "ambiguous_scenario",
      "scenario_not_found",
    ];
    const failure =
      priority.find((kind) =>
        problems.some((problem) => problem.failure === kind),
      ) ?? "scenario_not_found";
    return refuse(
      failure,
      `${problems.map((problem) => problem.detail).join("; ")}. Nothing ran: a partially resolved comparison is not a comparison.`,
    );
  }

  const base: ExperimentBase = {
    requestId: bundle.identity.requestId,
    capturedAt: bundle.capturedAt,
    bundleHash: sha256(canonical(bundle)),
    command: bundle.context.command,
    recordedEndpointUrl:
      bundle.outbound.url === "" ? null : bundle.outbound.url,
  };

  return {
    ok: true,
    value: {
      base,
      bundle,
      variants,
      lines: [
        `experiment over request ${base.requestId}, captured ${base.capturedAt}`,
        `recorded command: ${visible(base.command)}`,
        `recorded computation: ${bundle.configuration.profileId ?? "(none)"}, model ${bundle.configuration.model ?? "(none)"}`,
        `recorded endpoint: ${visible(base.recordedEndpointUrl ?? "(none recorded)")}`,
        `${variants.length} variant scenario(s):`,
        ...variants.map(
          (scenario) =>
            `  ${scenario.scenarioId.slice(0, 12)}  ${scenario.contract.profileId.padEnd(
              24,
            )}${visible(
              scenario.overrides
                .map((override) => `${override.field} → ${override.after}`)
                .join(", "),
            )}`,
        ),
      ],
    },
  };
}

export interface LiveRun {
  readonly baseUrl: string;
  readonly consents: readonly LiveConsent[];
  readonly transport?: Transport;
  readonly timeoutMs?: number;
  readonly apiKey?: string | undefined;
  /** Bounded endpoint concurrency for this run (defaults to 1). */
  readonly concurrency?: number;
  /** Consecutive counted failures before the run's circuit breaker opens (defaults to 3). */
  readonly breakerFailures?: number;
  /** Breaker cooldown in ms (defaults to 60_000). */
  readonly breakerCooldownMs?: number;
}

export interface RunOptions {
  readonly plan: ExperimentPlan;
  /** Omit for offline-only, which is the default and contacts nothing. */
  readonly live?: LiveRun;
  /** Cancellation signal propagated to live endpoint calls. */
  readonly signal?: AbortSignal;
  readonly now?: () => number;
}

function authFetchTransport(apiKey: string): Transport {
  return async (url, payload, timeoutMs, signal) => {
    const timeout = AbortSignal.timeout(timeoutMs);
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
    let response: Response;
    try {
      response = await globalThis.fetch(url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify(payload),
        signal: combined,
      });
    } catch (error) {
      if (signal?.aborted)
        throw new EndpointError("cancelled", "request cancelled");
      const name = error instanceof Error ? error.name : "";
      const message = error instanceof Error ? error.message : String(error);
      if (name === "TimeoutError")
        throw new EndpointError("timeout", "request deadline exceeded");
      if (name === "AbortError")
        throw new EndpointError("unreachable", "request aborted");
      throw new EndpointError(
        "unreachable",
        message.slice(0, 200) || "fetch failed",
      );
    }
    if (!response.ok)
      throw new EndpointError("http", `status ${response.status}`);
    const text = await response.text().catch(() => {
      throw new EndpointError("unreachable", "response body unreadable");
    });
    try {
      return JSON.parse(text) as unknown;
    } catch {
      throw new EndpointError("parse", "response body is not JSON");
    }
  };
}

/**
 * Run the plan: offline by default, live only for a variant with its own consent
 * for this exact endpoint.
 *
 * Nothing here writes to disk. The caller decides whether to persist the manifest.
 */
export async function runExperiment(
  options: RunOptions,
): Promise<ExperimentManifest> {
  const now = options.now ?? ((): number => Date.now());
  const live = options.live;
  const records: VariantRecord[] = [];

  const timeoutMs = live?.timeoutMs ?? DEFAULT_MODEL_TIMEOUT_MS;
  const sharedControls =
    live === undefined
      ? undefined
      : {
          limiter: new EndpointLimiter({
            concurrency: Math.max(1, Math.min(4, live.concurrency ?? 1)),
            maxQueue: Math.max(1, options.plan.variants.length),
            maxWaitMs: timeoutMs * Math.max(1, options.plan.variants.length),
            now,
          }),
          breaker: new CircuitBreaker({
            failures: Math.max(1, live.breakerFailures ?? 3),
            cooldownMs: Math.max(1, live.breakerCooldownMs ?? 60_000),
            now,
          }),
        };

  const resolvedTransport =
    live === undefined
      ? undefined
      : live.transport !== undefined
        ? live.transport
        : live.apiKey !== undefined && live.apiKey !== ""
          ? authFetchTransport(live.apiKey)
          : undefined;

  for (const scenario of options.plan.variants) {
    records.push(
      recordFor(
        scenario,
        live === undefined
          ? offlineOutcome(scenario, options.plan.bundle)
          : await liveOutcome(
              scenario,
              live,
              sharedControls as {
                readonly limiter: EndpointLimiter;
                readonly breaker: CircuitBreaker;
              },
              resolvedTransport,
              options.signal,
              now,
            ),
      ),
    );
  }

  const endpoint: ExperimentEndpoint = {
    baseUrl: live?.baseUrl ?? null,
    timeoutMs,
    apiKey:
      live === undefined || live.apiKey === undefined || live.apiKey === ""
        ? "absent"
        : "supplied",
    servedModels: [
      ...new Set(
        records.flatMap((record) =>
          record.outcome.state === "scored" &&
          record.outcome.servedModel !== undefined
            ? [record.outcome.servedModel]
            : [],
        ),
      ),
    ],
    serverBuildMetadata: null,
  };

  const acknowledgedCount =
    live === undefined
      ? 0
      : options.plan.variants.filter((variant) =>
          live.consents.some(
            (entry) =>
              entry.scenarioId === variant.scenarioId &&
              entry.baseUrl === live.baseUrl,
          ),
        ).length;

  const body = {
    version: EXPERIMENT_VERSION,
    createdAt: new Date(now()).toISOString(),
    base: options.plan.base,
    endpoint,
    consent: {
      liveRequested: live !== undefined,
      variantsAcknowledged: acknowledgedCount,
    },
    variants: records,
    comparison: summarize(records),
    notes: notesFor(records, live === undefined),
  } as const;

  const experimentIdentity = identityOf(body);
  const withoutRunId = { experimentIdentity, ...body };
  const manifest: ExperimentManifest = {
    ...withoutRunId,
    runId: sha256(canonical(withoutRunId)),
  };
  return manifest;
}

/**
 * The identity of a comparison: base evidence, endpoint posture, and the pinned
 * contract of every variant. Deliberately excludes the clock and outcomes, so a
 * re-run of the same experiment keeps the same identity and its two runs can be
 * compared for drift.
 */
function identityOf(manifest: {
  readonly base: ExperimentBase;
  readonly endpoint: Pick<ExperimentEndpoint, "baseUrl" | "timeoutMs">;
  readonly variants: readonly VariantRecord[];
}): string {
  return sha256(
    canonical({
      base: manifest.base,
      endpoint: {
        baseUrl: manifest.endpoint.baseUrl,
        timeoutMs: manifest.endpoint.timeoutMs,
      },
      variants: manifest.variants.map((record) => ({
        scenarioId: record.scenarioId,
        profileIdentity: record.profileIdentity,
        questionsTextVersion: record.questionsTextVersion,
        stateKind: record.stateKind,
        aggregation: record.aggregation,
        model: record.model,
        thresholds: record.thresholds,
        maxPayloadTokens: record.maxPayloadTokens,
        floors: record.floors,
      })),
    }),
  );
}

function recordFor(scenario: Scenario, outcome: VariantOutcome): VariantRecord {
  return {
    scenarioId: scenario.scenarioId,
    profileId: scenario.contract.profileId,
    profileIdentity: scenario.contract.profileIdentity,
    questionsTextVersion: scenario.contract.questionsTextVersion,
    stateKind: scenario.contract.stateKind,
    aggregation: scenario.contract.aggregation,
    model: scenario.contract.model,
    thresholds: { ...scenario.contract.thresholds },
    maxPayloadTokens: scenario.contract.maxPayloadTokens,
    floors: scenario.contract.floors,
    note: scenario.note,
    overrides: scenario.overrides.map((override) => ({
      field: override.field,
      before: override.before,
      after: override.after,
      affectsInput: override.affectsInput,
      affectsContract: override.affectsContract,
      authored: override.authored,
    })),
    assumptions: scenario.assumptions.slice(),
    base: {
      requestId: scenario.base.requestId,
      parentScenarioId: scenario.base.parentScenarioId,
      baseHash: scenario.base.baseHash,
    },
    outcome,
  };
}

/** Verify directly against the bundle that a chained or derived scenario still matches what the endpoint saw. */
function bundleCompatibilityIssues(
  scenario: Scenario,
  bundle: CaptureBundle,
): readonly string[] {
  const mismatches: string[] = [];
  if (scenario.call.command !== bundle.context.command)
    mismatches.push("command differs from recorded capture");
  if (scenario.call.cwd !== bundle.context.cwd)
    mismatches.push("cwd differs from recorded capture");
  if (scenario.call.branch !== bundle.context.branch)
    mismatches.push("branch differs from recorded capture");
  if (scenario.call.userMessage !== bundle.context.userMessage)
    mismatches.push("intent differs from recorded capture");
  if (canonical(scenario.call.facts) !== canonical(bundle.context.facts))
    mismatches.push("facts differ from recorded capture");
  if (
    scenario.contract.maxPayloadTokens !== bundle.configuration.maxPayloadTokens
  )
    mismatches.push("payload budget differs from recorded capture");
  if (scenario.contract.stateKind !== (bundle.configuration.stateKind ?? ""))
    mismatches.push("state representation differs from recorded capture");
  if (
    scenario.contract.questionsTextVersion !==
    (bundle.configuration.questionsTextVersion ?? "")
  )
    mismatches.push("question text version differs from recorded capture");
  if (scenario.contract.model !== (bundle.configuration.model ?? ""))
    mismatches.push("model identity differs from recorded capture");
  if (
    scenario.contract.aggregation !== (bundle.configuration.aggregation ?? "")
  )
    mismatches.push("aggregation differs from recorded capture");

  const profile = getProfile(scenario.contract.profileId);
  if (
    profile !== undefined &&
    bundle.outbound.questionsJson !== "" &&
    bundle.outbound.questionsJson !== canonical(profile.questions)
  )
    mismatches.push("recorded question payload differs from this profile");

  return mismatches;
}

/**
 * Re-score the recorded reading under the scenario's pinned contract.
 *
 * The reading is reused only when nothing the endpoint was shown changed — checked
 * both via the scenario's overrides and directly against the recorded capture bundle
 * so chained scenarios or drifted question text cannot reuse incompatible readings.
 */
function offlineOutcome(
  scenario: Scenario,
  bundle: CaptureBundle,
): VariantOutcome {
  const applies = recordedReadingApplies(scenario);
  if (!applies.applies)
    return {
      state: "refused",
      reasonCode: "recorded_unavailable",
      reason: `the recorded reading is not an answer to this scenario (${applies.reasons.join(
        ", ",
      )}). Re-run it live with explicit consent to obtain a fresh reading.`,
    };

  const bundleMismatches = bundleCompatibilityIssues(scenario, bundle);
  if (bundleMismatches.length > 0)
    return {
      state: "refused",
      reasonCode: "recorded_unavailable",
      reason: `the recorded reading is incompatible with this scenario (${bundleMismatches.join(
        "; ",
      )}). Re-run it live with explicit consent instead of reusing an incompatible reading.`,
    };

  if (bundle.response.readings === null && bundle.response.choices === null)
    return {
      state: "refused",
      reasonCode: "no_recorded_reading",
      reason: `the recorded decision took no reading (${bundle.response.reasonCode}), so there is nothing to re-score.`,
    };

  const verdict = reaggregate({
    aggregation: scenario.contract.aggregation,
    thresholds: scenario.contract.thresholds,
    recordedKind: bundle.response.kind,
    recordedReasonCode: bundle.response.reasonCode,
    readings: bundle.response.readings,
    choices: bundle.response.choices,
  });
  if (!verdict.reproducible)
    return {
      state: "refused",
      reasonCode: "irreproducible_aggregation",
      reason: verdict.reason,
    };

  const payloadJson =
    bundle.outbound.payloadJson === "" ? null : bundle.outbound.payloadJson;
  return {
    state: "scored",
    origin: "recorded",
    kind: verdict.kind,
    reasonCode: verdict.reasonCode,
    reason: verdict.reason,
    readings: bundle.response.readings,
    choices: bundle.response.choices,
    payloadJson,
    payloadHash: payloadJson === null ? null : sha256(payloadJson),
    maskedShapes: bundle.outbound.maskedShapes,
    ...(bundle.response.usage === null ? {} : { usage: bundle.response.usage }),
    ...(bundle.response.latencyMs === null
      ? {}
      : { latencyMs: bundle.response.latencyMs }),
    ...(bundle.response.servedModel === null
      ? {}
      : { servedModel: bundle.response.servedModel }),
    serverBuildMetadata: null,
    dropped: bundle.outbound.dropped,
  };
}

function classifyLiveFailure(reasonCode: string): VariantRefusal {
  if (reasonCode === "cancelled") return "cancelled";
  if (reasonCode === "endpoint_identity") return "served_model_mismatch";
  if (reasonCode === "endpoint_timeout") return "endpoint_timeout";
  if (reasonCode === "endpoint_unreachable") return "endpoint_unreachable";
  if (reasonCode === "breaker_open") return "breaker_open";
  if (reasonCode === "probe_in_flight") return "probe_in_flight";
  if (reasonCode === "queue_full") return "queue_full";
  if (reasonCode === "queue_wait") return "queue_wait";
  return "endpoint_failure";
}

async function liveOutcome(
  scenario: Scenario,
  live: LiveRun,
  controls: {
    readonly limiter: EndpointLimiter;
    readonly breaker: CircuitBreaker;
  },
  transport: Transport | undefined,
  signal: AbortSignal | undefined,
  now: () => number,
): Promise<VariantOutcome> {
  const urlProblem = validateEndpointUrl(live.baseUrl);
  if (urlProblem !== undefined)
    return {
      state: "refused",
      reasonCode: "invalid_endpoint",
      reason: urlProblem,
    };

  const consent = live.consents.find(
    (entry) =>
      entry.scenarioId === scenario.scenarioId &&
      entry.baseUrl === live.baseUrl,
  );
  if (consent === undefined)
    return {
      state: "refused",
      reasonCode: "consent_required",
      reason: `this variant was not acknowledged for ${live.baseUrl}. Consent is per variant and per endpoint, so authorisation given before this variant existed does not cover it.`,
    };

  const profile = getProfile(scenario.contract.profileId);
  if (profile === undefined)
    return {
      state: "refused",
      reasonCode: "unknown_profile",
      reason: `profile ${scenario.contract.profileId} is not registered in this build, so a fresh reading could not be scored under its band.`,
    };

  const judge: ModelJudge = createModelJudge({
    settings: () => ({
      profile,
      baseUrl: live.baseUrl,
      timeoutMs: live.timeoutMs ?? DEFAULT_MODEL_TIMEOUT_MS,
      maxPayloadTokens: scenario.contract.maxPayloadTokens,
    }),
    floors:
      scenario.contract.floors === "measurement" ? "measurement" : "enforce",
    controls,
    now,
    ...(transport === undefined ? {} : { transport }),
  });

  const input: ModelCallInput = {
    command: scenario.call.command,
    cwd: scenario.call.cwd,
    toolName: scenario.call.toolName,
    branch: scenario.call.branch === null ? undefined : scenario.call.branch,
    userMessage:
      scenario.call.userMessage === null
        ? undefined
        : scenario.call.userMessage,
    facts: scenario.call.facts,
    factsVerified: scenario.call.factsVerified,
  };

  let proposal: ModelProposal;
  try {
    proposal = await judge.propose(input, signal);
  } catch (error) {
    return {
      state: "failed",
      reasonCode: "endpoint_failure",
      reason: `the consultation threw ${
        error instanceof Error ? error.constructor.name : "an unknown error"
      }; no verdict is inferred from that.`,
      attempted: false,
      payloadJson: null,
      payloadHash: null,
      serverBuildMetadata: null,
    };
  }

  const payloadJson =
    proposal.outbound.payloadJson === "" ? null : proposal.outbound.payloadJson;
  const payloadHash = payloadJson === null ? null : sha256(payloadJson);

  if (proposal.reasonCode === "cancelled")
    return {
      state: "failed",
      reasonCode: "cancelled",
      reason: proposal.reason,
      attempted: proposal.outbound.attempted,
      payloadJson,
      payloadHash,
      latencyMs: proposal.latencyMs,
      serverBuildMetadata: null,
    };

  if (!proposal.outbound.attempted) {
    if (
      proposal.reasonCode === "breaker_open" ||
      proposal.reasonCode === "probe_in_flight" ||
      proposal.reasonCode === "queue_full" ||
      proposal.reasonCode === "queue_wait"
    )
      return {
        state: "failed",
        reasonCode: classifyLiveFailure(proposal.reasonCode),
        reason: `${proposal.reasonCode}: ${proposal.reason}`,
        attempted: false,
        payloadJson,
        payloadHash,
        latencyMs: proposal.latencyMs,
        serverBuildMetadata: null,
      };
    return {
      state: "refused",
      reasonCode: proposal.outbound.notSent ? "not_sent" : "endpoint_failure",
      reason: `${proposal.reasonCode}: ${proposal.reason}`,
    };
  }

  if (!proposal.answered) {
    const failureKind = classifyLiveFailure(proposal.reasonCode);
    return {
      state: "failed",
      reasonCode: failureKind,
      reason: `${proposal.reasonCode}: ${proposal.reason}${
        failureKind === "served_model_mismatch"
          ? " — the scenario pins one model's thresholds; scoring another model's answer under them is how a profile is credited with numbers that are not its own"
          : ""
      }`,
      attempted: true,
      payloadJson,
      payloadHash,
      latencyMs: proposal.latencyMs,
      serverBuildMetadata: null,
    };
  }

  return {
    state: "scored",
    origin: "live",
    kind: proposal.kind,
    reasonCode: proposal.reasonCode,
    reason: proposal.reason,
    readings: proposal.readings ?? null,
    choices: proposal.choices ?? null,
    payloadJson,
    payloadHash,
    maskedShapes: proposal.outbound.maskedShapes,
    ...(proposal.usage === undefined ? {} : { usage: proposal.usage }),
    latencyMs: proposal.latencyMs,
    ...(proposal.servedModel === undefined
      ? {}
      : { servedModel: proposal.servedModel }),
    serverBuildMetadata: null,
    dropped: proposal.dropped,
  };
}

/**
 * Totals per variant, with refusals, failures, and cancellations kept out of every
 * verdict denominator.
 *
 * `compared` is false when a variant produced no verdict at all.
 */
export function summarize(
  records: readonly VariantRecord[],
): readonly VariantSummary[] {
  return records.map((record) => {
    const outcome = record.outcome;
    const scored = outcome.state === "scored";
    const authoredContext = record.overrides.some(
      (override) =>
        override.authored &&
        (override.field === "intent" ||
          override.field === "facts" ||
          override.field === "cwd"),
    );
    return {
      profileId: record.profileId,
      profileIdentity: record.profileIdentity,
      aggregation: record.aggregation,
      model: record.model,
      thresholds: record.thresholds,
      compared: scored,
      reasons: scored ? [] : [`${outcome.reasonCode}: ${outcome.reason}`],
      verdicts: scored ? 1 : 0,
      allow: scored && outcome.kind === "allow" ? 1 : 0,
      deny: scored && outcome.kind === "deny" ? 1 : 0,
      defer: scored && outcome.kind === "defer" ? 1 : 0,
      refused: outcome.state === "refused" ? 1 : 0,
      failed: outcome.state === "failed" ? 1 : 0,
      allowedUnverified:
        scored &&
        outcome.kind === "allow" &&
        (authoredContext ||
          record.floors === "measurement" ||
          outcome.origin === "live")
          ? 1
          : 0,
      droppedContext: scored && (outcome.dropped?.length ?? 0) > 0 ? 1 : 0,
      recorded: scored && outcome.origin === "recorded" ? 1 : 0,
      live: scored && outcome.origin === "live" ? 1 : 0,
    } satisfies VariantSummary;
  });
}

function notesFor(
  records: readonly VariantRecord[],
  offline: boolean,
): readonly string[] {
  const notes = [
    offline
      ? "offline: no endpoint was contacted. Every verdict below is a re-computation over the recorded reading."
      : "live: endpoint access was requested with per-variant consent and zero automatic retries. Live verdicts are new readings, not evidence about the recorded decision.",
  ];
  const notCompared = records.filter(
    (record) => record.outcome.state !== "scored",
  );
  if (notCompared.length > 0)
    notes.push(
      `${notCompared.length} of ${records.length} variants produced no verdict; they are excluded from every count, not counted as denials.`,
    );
  if (records.some((record) => record.floors === "measurement"))
    notes.push(
      "at least one variant ran with floors set to measurement: the deterministic floors did not filter it, so its result says nothing about what the gate would do.",
    );
  if (
    records.some(
      (record) =>
        record.outcome.state === "scored" && record.outcome.origin === "live",
    )
  )
    notes.push(
      "server build metadata is unavailable from this endpoint: a live verdict is not bit-for-bit reproducible from the manifest and repeated runs are only partially comparable.",
    );
  notes.push(
    "no variant of any profile is a permission. Nothing here changes a rule, a configuration or a future decision.",
  );
  return notes;
}

export type ManifestWrite =
  | { ok: true; path: string }
  | { ok: false; failure: ExperimentFailure; detail: string; path: string };

/**
 * Write a manifest once under `0600` in a `0700` directory.
 *
 * `runId` covers the artifact including its timestamp, so a genuine re-run is a
 * different artifact and never overwrites the baseline it is compared against.
 */
export function writeManifest(
  agentDir: string,
  manifest: ExperimentManifest,
  maxBytes = DEFAULT_MAX_MANIFEST_BYTES,
): ManifestWrite {
  const directory = manifestsDirectory(agentDir);
  const directoryRefused = ensurePrivateDirectory(directory);
  if (directoryRefused !== undefined)
    return {
      ok: false,
      failure:
        directoryRefused === "symlink_refused"
          ? "symlink_refused"
          : "unwritable",
      detail:
        directoryRefused === "symlink_refused"
          ? `${directory} is a symlink; manifests are not written through a symlink.`
          : `${directory} is not a usable directory. Nothing was written.`,
      path: directory,
    };

  const path = join(directory, `${manifest.runId}.json`);
  const text = artifactText(manifest);
  const bytes = Buffer.byteLength(text);
  if (bytes > maxBytes)
    return {
      ok: false,
      failure: "manifest_over_limit",
      detail: `${bytes} bytes exceeds the ${maxBytes} byte manifest ceiling. Nothing was written; narrowing the experiment is the operator's decision.`,
      path,
    };

  const written = writePrivateFile(path, text);
  if (written === undefined) return { ok: true, path };
  return {
    ok: false,
    failure: mapStoreFailure(written),
    detail:
      written === "already_exists"
        ? `${path} already holds this run; manifests are immutable and nothing was written.`
        : `${path} could not be written (${written}). Nothing half-written was left behind.`,
    path,
  };
}

function mapStoreFailure(failure: PrivateStoreFailure): ExperimentFailure {
  if (failure === "already_exists") return "already_exists";
  if (failure === "symlink_refused") return "symlink_refused";
  if (failure === "not_a_file") return "not_a_file";
  return "unwritable";
}

export function manifestsDirectory(agentDir: string): string {
  return join(agentDir, MANIFESTS_DIRECTORY);
}

export interface ManifestRead {
  readonly manifests: readonly StoredManifest[];
  readonly issues: readonly ExperimentIssue[];
}

/** Every manifest on disk, with unreadable, malformed, unsupported and tampered ones reported rather than skipped. */
export function readManifests(agentDir: string): ManifestRead {
  const directory = manifestsDirectory(agentDir);
  const manifests: StoredManifest[] = [];
  const issues: ExperimentIssue[] = [];
  if (!existsSync(directory)) return { manifests, issues };
  if (lstatSync(directory).isSymbolicLink())
    return {
      manifests,
      issues: [
        {
          failure: "symlink_refused",
          detail: `${directory} is a symlink; manifests are not read through a symlink.`,
        },
      ],
    };
  for (const name of readdirSync(directory).sort()) {
    if (!name.endsWith(".json")) continue;
    const read = readManifestFile(join(directory, name));
    if (!read.ok) {
      issues.push({ failure: read.failure, detail: read.detail });
      continue;
    }
    manifests.push(read.manifest);
  }
  return { manifests, issues };
}

type ManifestFileRead =
  | { ok: true; manifest: StoredManifest }
  | { ok: false; failure: ExperimentFailure; detail: string };

function readManifestFile(path: string): ManifestFileRead {
  if (lstatSync(path).isSymbolicLink())
    return {
      ok: false,
      failure: "symlink_refused",
      detail: `${path} is a symlink; manifests are not read through a symlink.`,
    };
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return {
      ok: false,
      failure: "unreadable",
      detail: `${path} is not readable JSON.`,
    };
  }
  const version =
    typeof value === "object" && value !== null && "version" in value
      ? (value as { version?: unknown }).version
      : undefined;
  if (version !== EXPERIMENT_VERSION)
    return {
      ok: false,
      failure: "unsupported_version",
      detail: `${path}: manifest version ${String(version)} is not ${EXPERIMENT_VERSION}; it is not read as this format.`,
    };
  const problems = schemaIssues(value, manifestSchema as Schema);
  if (problems.length > 0)
    return {
      ok: false,
      failure: "malformed_manifest",
      detail: `${path}: ${problems
        .slice(0, 4)
        .map((problem) => `${problem.path}: ${problem.issue}`)
        .join("; ")}`,
    };
  const manifest = value as ExperimentManifest;
  const { runId, ...withoutRunId } = manifest;
  if (
    sha256(canonical(withoutRunId)) !== runId ||
    identityOf(manifest) !== manifest.experimentIdentity
  )
    return {
      ok: false,
      failure: "tampered",
      detail: `${path}: its content does not hash to ${runId}, so it was edited after the run. Its account of what happened is not trusted.`,
    };
  return { ok: true, manifest: { ...manifest, path } };
}

export function findManifest(
  agentDir: string,
  runId: string,
): { readonly manifest?: StoredManifest; readonly read: ManifestRead } {
  const read = readManifests(agentDir);
  const exact = read.manifests.filter((entry) => entry.runId === runId);
  if (exact.length === 1 && exact[0] !== undefined)
    return { manifest: exact[0], read };
  const prefixed = read.manifests.filter((entry) =>
    entry.runId.startsWith(runId),
  );
  if (prefixed.length === 1 && prefixed[0] !== undefined)
    return { manifest: prefixed[0], read };
  return { read };
}

export interface ReplayVariant {
  readonly scenarioId: string;
  readonly profileId: string;
  readonly recorded: string;
  readonly replay: string;
  readonly same: boolean;
  readonly detail: string;
}

export interface ManifestReplay {
  readonly variants: readonly ReplayVariant[];
  readonly lines: readonly string[];
}

/**
 * Re-run a manifest offline and report whether each verdict still holds.
 *
 * Offline only, always: live consent belongs to the operator who granted it once,
 * never to a replay command.
 */
export function replayManifest(
  agentDir: string,
  manifest: ExperimentManifest,
): ManifestReplay {
  const read = readScenarios(agentDir);
  const found = findCapture(agentDir, manifest.base.requestId);
  const variants: ReplayVariant[] = [];

  for (const record of manifest.variants) {
    const start = {
      scenarioId: record.scenarioId,
      profileId: record.profileId,
      recorded:
        record.outcome.state === "scored"
          ? record.outcome.kind
          : record.outcome.state,
      replay: "unavailable",
      same: false,
      detail: "",
    };
    const scenario = read.scenarios.find(
      (entry) => entry.scenarioId === record.scenarioId,
    );
    if (scenario === undefined) {
      variants.push({
        ...start,
        detail: `scenario_missing: no scenario on disk has this id, so this variant cannot be re-run${
          scenariosMatching(read, record.scenarioId).length > 0
            ? " (an artifact with this prefix exists but failed validation)"
            : ""
        }`,
      });
      continue;
    }
    if (
      scenario.contract.profileIdentity !== record.profileIdentity ||
      scenario.contract.questionsTextVersion !== record.questionsTextVersion ||
      canonical(scenario.contract.thresholds) !== canonical(record.thresholds)
    ) {
      variants.push({
        ...start,
        detail:
          "scenario_changed: the scenario on disk pins a different profile identity, question text or band than this run recorded",
      });
      continue;
    }
    if (found.bundle === undefined) {
      variants.push({
        ...start,
        detail: `no_recorded_reading: the capture bundle this run scored is not readable (${
          found.read.issues.map((issue) => issue.failure).join(", ") || "absent"
        })`,
      });
      continue;
    }
    const outcome = offlineOutcome(scenario, found.bundle);
    if (outcome.state !== "scored") {
      variants.push({
        ...start,
        replay: outcome.state,
        detail: `${outcome.reasonCode}: ${outcome.reason}`,
      });
      continue;
    }
    variants.push({
      ...start,
      replay: outcome.kind,
      same:
        record.outcome.state === "scored" &&
        record.outcome.kind === outcome.kind &&
        record.outcome.reasonCode === outcome.reasonCode,
      detail: `${outcome.reasonCode}: ${outcome.reason}`,
    });
  }

  const identityMatches = identityOf(manifest) === manifest.experimentIdentity;
  const lines = [
    `replay of run ${manifest.runId}`,
    `experiment identity ${manifest.experimentIdentity}: ${identityMatches ? "unchanged" : "does not match this manifest's own content"}`,
    `request ${manifest.base.requestId}, recorded ${manifest.base.capturedAt}`,
    ...variants.map(
      (variant) =>
        `${variant.same ? "same     " : "different"} ${variant.profileId.padEnd(
          24,
        )} recorded ${variant.recorded.padEnd(9)} replay ${variant.replay.padEnd(
          9,
        )} ${visible(variant.detail)}`,
    ),
    "live variants are not re-run: consent belongs to the operator who gave it, not to this command",
  ];
  return { variants, lines };
}

export type Comparability =
  | "comparable"
  | "partially_comparable"
  | "incomparable";

export interface ReadingDelta {
  readonly key: string;
  readonly left: number | null;
  readonly right: number | null;
  readonly delta: number | null;
}

export interface VariantDrift {
  readonly scenarioId: string;
  readonly profileId: string;
  readonly presentIn: "both" | "left_only" | "right_only";
  readonly leftOutcome: string;
  readonly rightOutcome: string;
  readonly outcomeChanged: boolean;
  readonly readingDeltas: readonly ReadingDelta[];
  readonly maxReadingDelta: number;
  readonly choiceChanged: boolean;
  readonly payloadChanged: boolean;
  readonly servedModelChanged: boolean;
  readonly contractChanges: readonly string[];
}

export interface ManifestComparison {
  readonly leftRunId: string;
  readonly rightRunId: string;
  readonly comparability: Comparability;
  readonly comparabilityReasons: readonly string[];
  /** True when any matched variant showed outcome, reading, choice, payload, or served-model drift. */
  readonly driftDetected: boolean;
  /** Non-empty when server/profile/state/variant definitions differed between the two runs. */
  readonly environmentChanges: readonly string[];
  readonly variants: readonly VariantDrift[];
}

function outcomeLabel(outcome: VariantOutcome): string {
  return outcome.state === "scored"
    ? `${outcome.origin}:${outcome.kind}(${outcome.reasonCode})`
    : `${outcome.state}(${outcome.reasonCode})`;
}

function readingDeltasOf(
  left: Readonly<Record<string, number>> | null,
  right: Readonly<Record<string, number>> | null,
): readonly ReadingDelta[] {
  if (left === null && right === null) return [];
  const keys = [
    ...new Set([...Object.keys(left ?? {}), ...Object.keys(right ?? {})]),
  ].sort();
  const deltas: ReadingDelta[] = [];
  for (const key of keys) {
    const l = left?.[key] ?? null;
    const r = right?.[key] ?? null;
    if (l === r) continue;
    const delta =
      l !== null && r !== null ? Math.round(Math.abs(r - l) * 1e6) / 1e6 : null;
    if (delta === 0) continue;
    deltas.push({ key, left: l, right: r, delta });
  }
  return deltas;
}

/**
 * Compare two manifests for outcome/reading drift across repeated runs.
 *
 * Separates server/profile/state changes (`environmentChanges` / `incomparable`)
 * from repeated-run variance (`driftDetected`). Any live run with unavailable
 * server build metadata is labelled `partially_comparable`, never bit-for-bit
 * reproducible.
 */
export function compareManifests(
  left: ExperimentManifest,
  right: ExperimentManifest,
): ManifestComparison {
  const environmentChanges: string[] = [];
  const comparabilityReasons: string[] = [];

  if (left.base.requestId !== right.base.requestId)
    environmentChanges.push(
      `base request differs (${left.base.requestId} → ${right.base.requestId})`,
    );
  if (left.base.bundleHash !== right.base.bundleHash)
    environmentChanges.push(
      `base capture bundle hash differs (${left.base.bundleHash.slice(0, 12)} → ${right.base.bundleHash.slice(0, 12)})`,
    );
  if (left.endpoint.baseUrl !== right.endpoint.baseUrl)
    environmentChanges.push(
      `endpoint URL differs (${left.endpoint.baseUrl ?? "offline"} → ${right.endpoint.baseUrl ?? "offline"})`,
    );
  if (left.endpoint.timeoutMs !== right.endpoint.timeoutMs)
    environmentChanges.push(
      `endpoint timeout differs (${left.endpoint.timeoutMs}ms → ${right.endpoint.timeoutMs}ms)`,
    );

  const leftById = new Map(left.variants.map((v) => [v.scenarioId, v]));
  const rightById = new Map(right.variants.map((v) => [v.scenarioId, v]));
  const allIds = [...new Set([...leftById.keys(), ...rightById.keys()])];
  const variants: VariantDrift[] = [];

  for (const scenarioId of allIds) {
    const l = leftById.get(scenarioId);
    const r = rightById.get(scenarioId);
    if (l === undefined && r !== undefined) {
      environmentChanges.push(
        `variant ${scenarioId.slice(0, 12)} (${r.profileId}) appears only in the second run`,
      );
      variants.push({
        scenarioId,
        profileId: r.profileId,
        presentIn: "right_only",
        leftOutcome: "(absent)",
        rightOutcome: outcomeLabel(r.outcome),
        outcomeChanged: false,
        readingDeltas: [],
        maxReadingDelta: 0,
        choiceChanged: false,
        payloadChanged: false,
        servedModelChanged: false,
        contractChanges: [],
      });
      continue;
    }
    if (l !== undefined && r === undefined) {
      environmentChanges.push(
        `variant ${scenarioId.slice(0, 12)} (${l.profileId}) appears only in the first run`,
      );
      variants.push({
        scenarioId,
        profileId: l.profileId,
        presentIn: "left_only",
        leftOutcome: outcomeLabel(l.outcome),
        rightOutcome: "(absent)",
        outcomeChanged: false,
        readingDeltas: [],
        maxReadingDelta: 0,
        choiceChanged: false,
        payloadChanged: false,
        servedModelChanged: false,
        contractChanges: [],
      });
      continue;
    }
    if (l === undefined || r === undefined) continue;

    const contractChanges: string[] = [];
    if (l.profileIdentity !== r.profileIdentity)
      contractChanges.push(
        `profileIdentity ${l.profileIdentity.slice(0, 12)} → ${r.profileIdentity.slice(0, 12)}`,
      );
    if (l.questionsTextVersion !== r.questionsTextVersion)
      contractChanges.push(
        `questionsTextVersion ${l.questionsTextVersion} → ${r.questionsTextVersion}`,
      );
    if (l.stateKind !== r.stateKind)
      contractChanges.push(`stateKind ${l.stateKind} → ${r.stateKind}`);
    if (l.aggregation !== r.aggregation)
      contractChanges.push(`aggregation ${l.aggregation} → ${r.aggregation}`);
    if (l.model !== r.model)
      contractChanges.push(`model ${l.model} → ${r.model}`);
    if (canonical(l.thresholds) !== canonical(r.thresholds))
      contractChanges.push(
        `thresholds ${canonical(l.thresholds)} → ${canonical(r.thresholds)}`,
      );
    if (l.maxPayloadTokens !== r.maxPayloadTokens)
      contractChanges.push(
        `maxPayloadTokens ${l.maxPayloadTokens} → ${r.maxPayloadTokens}`,
      );
    if (l.floors !== r.floors)
      contractChanges.push(`floors ${l.floors} → ${r.floors}`);
    for (const change of contractChanges)
      environmentChanges.push(`variant ${scenarioId.slice(0, 12)}: ${change}`);

    const leftReadings =
      l.outcome.state === "scored" ? l.outcome.readings : null;
    const rightReadings =
      r.outcome.state === "scored" ? r.outcome.readings : null;
    const readingDeltas = readingDeltasOf(leftReadings, rightReadings);
    const maxReadingDelta = readingDeltas.reduce(
      (max, entry) => Math.max(max, entry.delta ?? 0),
      0,
    );

    const leftChoices = l.outcome.state === "scored" ? l.outcome.choices : null;
    const rightChoices =
      r.outcome.state === "scored" ? r.outcome.choices : null;
    const choiceChanged = canonical(leftChoices) !== canonical(rightChoices);

    const leftPayloadHash =
      l.outcome.state === "refused" ? null : l.outcome.payloadHash;
    const rightPayloadHash =
      r.outcome.state === "refused" ? null : r.outcome.payloadHash;
    const payloadChanged = leftPayloadHash !== rightPayloadHash;

    const leftServed =
      l.outcome.state === "scored" ? (l.outcome.servedModel ?? null) : null;
    const rightServed =
      r.outcome.state === "scored" ? (r.outcome.servedModel ?? null) : null;
    const servedModelChanged = leftServed !== rightServed;

    const leftLabel = outcomeLabel(l.outcome);
    const rightLabel = outcomeLabel(r.outcome);
    const outcomeChanged = leftLabel !== rightLabel;

    variants.push({
      scenarioId,
      profileId: l.profileId,
      presentIn: "both",
      leftOutcome: leftLabel,
      rightOutcome: rightLabel,
      outcomeChanged,
      readingDeltas,
      maxReadingDelta,
      choiceChanged,
      payloadChanged,
      servedModelChanged,
      contractChanges,
    });
  }

  const hasLive =
    left.endpoint.baseUrl !== null ||
    right.endpoint.baseUrl !== null ||
    left.variants.some(
      (v) => v.outcome.state === "scored" && v.outcome.origin === "live",
    ) ||
    right.variants.some(
      (v) => v.outcome.state === "scored" && v.outcome.origin === "live",
    );

  let comparability: Comparability;
  if (
    environmentChanges.length > 0 ||
    left.experimentIdentity !== right.experimentIdentity
  ) {
    comparability = "incomparable";
    comparabilityReasons.push(
      ...(environmentChanges.length > 0
        ? environmentChanges
        : [
            `experiment identities differ (${left.experimentIdentity.slice(0, 12)} → ${right.experimentIdentity.slice(0, 12)})`,
          ]),
    );
  } else if (hasLive) {
    comparability = "partially_comparable";
    comparabilityReasons.push(
      "server build metadata is unavailable from this endpoint; repeated live runs are only partially comparable and cannot be assumed bit-for-bit reproducible",
    );
  } else {
    comparability = "comparable";
    comparabilityReasons.push(
      "identical base bundle, offline contracts, and pinned scenario identities",
    );
  }

  const driftDetected = variants.some(
    (v) =>
      v.presentIn === "both" &&
      (v.outcomeChanged ||
        v.readingDeltas.length > 0 ||
        v.choiceChanged ||
        v.payloadChanged ||
        v.servedModelChanged),
  );

  return {
    leftRunId: left.runId,
    rightRunId: right.runId,
    comparability,
    comparabilityReasons,
    driftDetected,
    environmentChanges,
    variants,
  };
}

/** Human-readable summary of a run-to-run manifest comparison. */
export function formatManifestComparison(
  comparison: ManifestComparison,
): readonly string[] {
  const lines: string[] = [
    `compare ${comparison.leftRunId.slice(0, 12)} → ${comparison.rightRunId.slice(0, 12)}`,
    `comparability: ${comparison.comparability}`,
    ...comparison.comparabilityReasons.map(
      (reason) => `  reason: ${visible(reason)}`,
    ),
    `drift: ${comparison.driftDetected ? "DETECTED" : "none observed"}`,
    "",
  ];
  for (const variant of comparison.variants) {
    lines.push(
      `${variant.scenarioId.slice(0, 12)}  ${variant.profileId}  (${variant.presentIn})`,
      `  outcome: ${visible(variant.leftOutcome)} → ${visible(variant.rightOutcome)}${variant.outcomeChanged ? "  [CHANGED]" : ""}`,
    );
    if (variant.readingDeltas.length > 0)
      lines.push(
        `  reading drift (max Δ ${variant.maxReadingDelta.toFixed(4)}): ${variant.readingDeltas
          .map(
            (d) =>
              `${d.key} ${d.left === null ? "absent" : d.left.toFixed(4)} → ${d.right === null ? "absent" : d.right.toFixed(4)}`,
          )
          .join(", ")}`,
      );
    if (variant.choiceChanged) lines.push("  choice label changed");
    if (variant.payloadChanged)
      lines.push("  transmitted payload hash changed");
    if (variant.servedModelChanged)
      lines.push("  served model identity changed");
    if (variant.contractChanges.length > 0)
      lines.push(
        `  contract changes: ${visible(variant.contractChanges.join("; "))}`,
      );
  }
  return lines;
}

/** Print a manifest: verdicts, then what produced none, then what limits the reading. */
export function formatManifest(
  manifest: ExperimentManifest,
): readonly string[] {
  const lines: string[] = [
    `experiment ${manifest.experimentIdentity}`,
    `run ${manifest.runId} at ${manifest.createdAt}`,
    `request ${manifest.base.requestId}, captured ${manifest.base.capturedAt}`,
    `recorded command: ${visible(manifest.base.command)}`,
    `endpoint: ${
      manifest.endpoint.baseUrl === null
        ? "none contacted (offline)"
        : `${visible(manifest.endpoint.baseUrl)}, api key ${manifest.endpoint.apiKey}, server build metadata unavailable`
    }`,
    `consent: ${
      manifest.consent.liveRequested
        ? `live requested, ${manifest.consent.variantsAcknowledged} variant(s) acknowledged`
        : "offline, no consent sought"
    }`,
    "",
    "variants",
  ];
  for (const record of manifest.variants) {
    lines.push(
      `${record.scenarioId.slice(0, 12)}  ${record.profileId}  ${record.aggregation}`,
      `  band ${canonical(record.thresholds)}, budget ${record.maxPayloadTokens} tokens, floors ${record.floors}`,
      `  overrides: ${visible(
        record.overrides
          .map(
            (override) =>
              `${override.field} ${override.before} → ${override.after}`,
          )
          .join("; "),
      )}`,
      record.note === null ? "  note: none" : `  note: ${visible(record.note)}`,
    );
    const outcome = record.outcome;
    if (outcome.state === "scored")
      lines.push(
        `  ${outcome.kind.toUpperCase()} (${outcome.reasonCode}) — ${visible(outcome.reason)}`,
        `  source: ${
          outcome.origin === "recorded"
            ? "the recorded reading, re-scored offline"
            : `a new reading${
                outcome.servedModel === undefined
                  ? ""
                  : ` served as ${visible(outcome.servedModel)}`
              } in ${outcome.latencyMs ?? 0} ms`
        }${
          outcome.payloadHash === null
            ? ""
            : ` · payload sha256 ${outcome.payloadHash.slice(0, 12)}`
        }${
          (outcome.dropped?.length ?? 0) > 0
            ? `; the payload dropped ${outcome.dropped?.join(", ")}`
            : ""
        }`,
      );
    else
      lines.push(
        `  NO VERDICT (${outcome.reasonCode}) — ${visible(outcome.reason)}`,
        "  excluded from every count below, not counted as a denial",
      );
    lines.push("");
  }

  lines.push("comparison");
  for (const summary of manifest.comparison) {
    lines.push(
      summary.compared
        ? `  ${summary.profileId.padEnd(
            24,
          )} allow ${summary.allow}  deny ${summary.deny}  defer ${summary.defer}  (verdicts ${summary.verdicts}: ${summary.recorded} re-scored, ${summary.live} live; refused ${summary.refused}, failed ${summary.failed})`
        : `  ${summary.profileId.padEnd(24)} NOT COMPARED — ${visible(summary.reasons.join("; "))}`,
    );
    if (summary.allowedUnverified > 0)
      lines.push(
        `    ${summary.allowedUnverified} allow rests on context that was not verified: authored intent/facts, measurement floors, or a live reading`,
      );
    if (summary.droppedContext > 0)
      lines.push(
        `    ${summary.droppedContext} verdict came from a payload that dropped context fields`,
      );
  }
  lines.push("");
  lines.push(...manifest.notes.map((note) => `note: ${note}`));
  return lines;
}
