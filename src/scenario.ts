/**
 * Derived scenarios: one recorded call, re-asked under an explicit assumption.
 *
 * An operator comparing experiments wants to ask "what would this call have looked
 * like under the judge-band profile, or with a different working directory, or with
 * more context budget?" without editing the configuration the gate runs on and
 * without overwriting the evidence the real decision left. A **scenario** is that
 * question, written down: a parent (a recorded decision, or another scenario), the
 * fields deliberately changed, and everything that must therefore stay the same.
 *
 * What makes the artifact worth keeping rather than a scratch note:
 *
 * - **Provenance is preserved, not summarised.** Every override records the field,
 *   the value it replaced and the value that replaced it, and says whether the new
 *   value was *authored* for the experiment or read from evidence. A user-written
 *   intent is an experimental assumption; it is not a newly verified statement of
 *   what a human asked for, and nothing downstream may treat it as one.
 * - **An override that changes the input invalidates the recorded reading.** A
 *   reading is an answer about specific bytes. Change cwd, intent, facts or the
 *   budget that drops fields, and the recorded answer is about a different call.
 *   That is recorded as a fact about the scenario (`affectsInput`), which is what
 *   lets `src/experiment.ts` refuse to reuse a reading instead of quietly scoring it.
 * - **It carries no authority.** A scenario is an input to an offline re-computation
 *   or to an explicitly live experiment. It is not a rule, not a grant, and it never
 *   reaches the gate; nothing in this module is imported by the handler.
 * - **It is immutable, private and self-verifying.** Written once under a
 *   content-derived id, `0600` in a `0700` directory, with an existing id refused
 *   rather than rewritten. A hand-edited artifact fails its own content hash on the
 *   way back in, so "this is what the experiment said" stays checkable.
 */

import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { CaptureBundle } from "./capture.js";
import {
  canonical,
  getProfile,
  PROFILES,
  profileIdentity,
} from "./decisions/profile.js";
import { ensurePrivateDirectory, writePrivateFile } from "./private-store.js";
import {
  modelIdentityString,
  nullableString,
  numberMap,
  payloadBudget,
  profileIdentityString,
  type Schema,
  schemaIssues,
  versionString,
} from "./schema.js";

export const SCENARIO_VERSION = "pi-permissions-scenario/1";
export const SCENARIOS_DIRECTORY = "pi-permissions-scenarios";
export const DEFAULT_MAX_SCENARIO_BYTES = 65_536;

/** Strip `readonly` so a derivation can build an artifact field by field. */
type Mutable<T> = { -readonly [K in keyof T]: T[K] };

/** How a derived scenario knows the call it is about. */
export interface ScenarioBase {
  /** `capture` derives from a recorded decision; `scenario` derives from a scenario. */
  readonly kind: "capture" | "scenario";
  /**
   * The recorded request this scenario traces back to, inherited through a chain.
   * Null only when the chain reaches nothing recorded, in which case the scenario
   * can be run live and nothing else.
   */
  readonly requestId: string | null;
  readonly sessionId: string | null;
  readonly turnId: string | null;
  readonly toolCallId: string | null;
  /** The scenario this one was derived from, or null when the parent is a capture. */
  readonly parentScenarioId: string | null;
  /** Content hash of the artifact this was derived from. */
  readonly baseHash: string | null;
  /** When the base was captured, as recorded — not when this scenario was written. */
  readonly capturedAt: string | null;
  /** Where the recorded reading came from. A url, not a trust guarantee. */
  readonly endpointUrl: string | null;
}

/** The call as this scenario will present it. Raw, like capture: never a mask. */
export interface ScenarioCall {
  readonly toolName: string;
  readonly command: string;
  readonly cwd: string;
  readonly branch: string | null;
  readonly userMessage: string | null;
  /** `scenario-override` marks text authored for this experiment, never observed input. */
  readonly intentSource: string | null;
  readonly facts: readonly string[];
  /** True only when the facts came from the recorded decision and were verified there. */
  readonly factsVerified: boolean;
}

/**
 * The computation this scenario asks for.
 *
 * Pinned rather than looked up at run time, so a reading cannot be scored under a
 * band it was not produced under. Derived from a capture, it carries the values the
 * recorded decision was actually scored under, which are not necessarily today's.
 */
export interface ScenarioContract {
  readonly profileId: string;
  readonly profileIdentity: string;
  readonly questionsTextVersion: string;
  readonly stateKind: string;
  readonly aggregation: string;
  readonly model: string;
  readonly thresholds: Readonly<Record<string, number>>;
  readonly maxPayloadTokens: number;
  /**
   * Whether the deterministic floors filter this scenario's input. `gate` behaves as
   * the live gate does; `measurement` skips them so a floor-blocked command can still
   * be studied — and says so in the artifact rather than hiding it.
   */
  readonly floors: "gate" | "measurement";
}

/** One deliberate change, with what it replaced and what it costs. */
export interface ScenarioOverride {
  readonly field:
    | "profile"
    | "cwd"
    | "intent"
    | "facts"
    | "maxPayloadTokens"
    | "floors";
  readonly before: string;
  readonly after: string;
  /** True when the change alters what the model is shown, so a recorded reading is about something else. */
  readonly affectsInput: boolean;
  /** True when the change alters the computation a reading is scored under. */
  readonly affectsContract: boolean;
  /** True when `after` was authored for this scenario rather than read from evidence. */
  readonly authored: boolean;
}

export interface Scenario {
  readonly version: typeof SCENARIO_VERSION;
  /** Content identity of everything else in this artifact, so the same experiment names the same scenario. */
  readonly scenarioId: string;
  readonly createdAt: string;
  readonly note: string | null;
  readonly base: ScenarioBase;
  readonly call: ScenarioCall;
  readonly contract: ScenarioContract;
  readonly overrides: readonly ScenarioOverride[];
  /** Plain-language limits on what this artifact can support, written at derivation. */
  readonly assumptions: readonly string[];
}

const overrideSchema = {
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
    field: {
      type: "string",
      enum: ["profile", "cwd", "intent", "facts", "maxPayloadTokens", "floors"],
    },
    before: { type: "string" },
    after: { type: "string" },
    affectsInput: { type: "boolean" },
    affectsContract: { type: "boolean" },
    // Required rather than defaulted: a missing flag would silently present an
    // authored value as one that came from evidence.
    authored: { type: "boolean" },
  },
} as const satisfies Schema;

export const scenarioSchema = {
  type: "object",
  additionalProperties: false,
  required: [
    "version",
    "scenarioId",
    "createdAt",
    "note",
    "base",
    "call",
    "contract",
    "overrides",
    "assumptions",
  ],
  properties: {
    version: { type: "string", const: SCENARIO_VERSION },
    scenarioId: profileIdentityString,
    createdAt: { type: "string", minLength: 1 },
    note: nullableString,
    base: {
      type: "object",
      additionalProperties: false,
      required: [
        "kind",
        "requestId",
        "sessionId",
        "turnId",
        "toolCallId",
        "parentScenarioId",
        "baseHash",
        "capturedAt",
        "endpointUrl",
      ],
      properties: {
        kind: { type: "string", enum: ["capture", "scenario"] },
        requestId: nullableString,
        sessionId: nullableString,
        turnId: nullableString,
        toolCallId: nullableString,
        parentScenarioId: { type: "string", nullable: true, maxLength: 64 },
        baseHash: profileIdentityString,
        capturedAt: nullableString,
        endpointUrl: { type: "string", nullable: true, maxLength: 2048 },
      },
    },
    call: {
      type: "object",
      additionalProperties: false,
      required: [
        "toolName",
        "command",
        "cwd",
        "branch",
        "userMessage",
        "intentSource",
        "facts",
        "factsVerified",
      ],
      properties: {
        toolName: { type: "string", minLength: 1 },
        command: { type: "string", maxLength: 81768 },
        cwd: { type: "string", pattern: "^/[^\u0000]*$" },
        branch: nullableString,
        userMessage: { type: "string", nullable: true, maxLength: 81768 },
        intentSource: nullableString,
        facts: {
          type: "array",
          maxItems: 16,
          items: { type: "string", maxLength: 4096 },
        },
        factsVerified: { type: "boolean" },
      },
    },
    contract: {
      type: "object",
      additionalProperties: false,
      required: [
        "profileId",
        "profileIdentity",
        "questionsTextVersion",
        "stateKind",
        "aggregation",
        "model",
        "thresholds",
        "maxPayloadTokens",
        "floors",
      ],
      properties: {
        profileId: { type: "string", minLength: 1, maxLength: 64 },
        profileIdentity: profileIdentityString,
        questionsTextVersion: versionString,
        stateKind: { type: "string", minLength: 1, maxLength: 64 },
        aggregation: { type: "string", minLength: 1, maxLength: 64 },
        model: modelIdentityString,
        thresholds: numberMap,
        maxPayloadTokens: payloadBudget,
        floors: { type: "string", enum: ["gate", "measurement"] },
      },
    },
    overrides: {
      type: "array",
      minItems: 1,
      maxItems: 8,
      items: overrideSchema,
    },
    assumptions: {
      type: "array",
      maxItems: 16,
      items: { type: "string", minLength: 1, maxLength: 1000 },
    },
  },
} as const satisfies Schema;

/**
 * The operator's experiment file: the changes to make, and nothing else.
 *
 * Validated with the same schema machinery as configuration and evidence, so an
 * override that is misspelled, out of range, or asking for something this package
 * refuses to assert is a named validation failure rather than a silently ignored
 * key. `command` is deliberately absent: a scenario varies the *context* of a call,
 * and a different command is a different call, which belongs in a capture.
 */
export const experimentSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    profile: { type: "string", minLength: 1, maxLength: 64 },
    cwd: { type: "string", pattern: "^/[^\u0000]*$" },
    intent: { type: "string", minLength: 1, maxLength: 81768 },
    facts: {
      type: "array",
      minItems: 1,
      maxItems: 16,
      items: { type: "string", minLength: 1, maxLength: 4096 },
    },
    maxPayloadTokens: payloadBudget,
    floors: { type: "string", enum: ["gate", "measurement"] },
    note: { type: "string", minLength: 1, maxLength: 400 },
  },
} as const satisfies Schema;

export interface ExperimentConfig {
  readonly profile?: string;
  readonly cwd?: string;
  readonly intent?: string;
  readonly facts?: readonly string[];
  readonly maxPayloadTokens?: number;
  readonly floors?: "gate" | "measurement";
  readonly note?: string;
}

export type ScenarioFailure =
  | "experiment_invalid"
  | "no_overrides"
  | "unknown_profile"
  | "override_no_effect"
  | "no_recorded_computation"
  | "unsupported_version"
  | "malformed_scenario"
  | "tampered"
  | "scenario_over_limit"
  | "already_exists"
  | "symlink_refused"
  | "not_a_file"
  | "unreadable"
  | "unwritable";

export interface ScenarioIssue {
  readonly failure: ScenarioFailure;
  readonly detail: string;
}

type Refusal = { ok: false; failure: ScenarioFailure; detail: string };

export type ExperimentRead =
  | { ok: true; experiment: ExperimentConfig }
  | (Refusal & { experiment?: undefined });

const refuse = (failure: ScenarioFailure, detail: string): Refusal => ({
  ok: false,
  failure,
  detail,
});

/** Canonical key order, re-indented: diffable byte-for-byte and readable by a person. */
export function artifactText(value: unknown): string {
  return `${JSON.stringify(JSON.parse(canonical(value)), null, 2)}\n`;
}

function sha256(text: string): string {
  // Same construction as `profileIdentity`: an artifact id has to be the kind of
  // hash the rest of this package already treats as a content identity.
  return createHash("sha256").update(text).digest("hex");
}

/** The content id of an artifact, computed over everything except the id itself. */
export function scenarioIdOf(scenario: Omit<Scenario, "scenarioId">): string {
  return sha256(canonical(scenario));
}

/** Validate an experiment object, naming every way it fails rather than the first. */
export function parseExperimentConfig(value: unknown): ExperimentRead {
  const issues = schemaIssues(value, experimentSchema as Schema);
  if (issues.length > 0)
    return refuse(
      "experiment_invalid",
      issues
        .slice(0, 6)
        .map((issue) => `${issue.path}: ${issue.issue}`)
        .join("; "),
    );
  const supplied = value as Record<string, unknown>;
  const experiment: ExperimentConfig = {
    ...(typeof supplied.profile === "string"
      ? { profile: supplied.profile }
      : {}),
    ...(typeof supplied.cwd === "string" ? { cwd: supplied.cwd } : {}),
    ...(typeof supplied.intent === "string" ? { intent: supplied.intent } : {}),
    ...(Array.isArray(supplied.facts)
      ? { facts: (supplied.facts as readonly string[]).slice() }
      : {}),
    ...(typeof supplied.maxPayloadTokens === "number"
      ? { maxPayloadTokens: supplied.maxPayloadTokens }
      : {}),
    ...(supplied.floors === "gate" || supplied.floors === "measurement"
      ? { floors: supplied.floors }
      : {}),
    ...(typeof supplied.note === "string" ? { note: supplied.note } : {}),
  };
  return { ok: true, experiment };
}

/** Read and validate an experiment file. An unreadable or unparseable file is a validation failure. */
export function readExperimentConfig(path: string): ExperimentRead {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return refuse("experiment_invalid", `${path} could not be read.`);
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return refuse(
      "experiment_invalid",
      `${path} is not JSON; an experiment file is one JSON object.`,
    );
  }
  return parseExperimentConfig(value);
}

export type Derivation =
  | { ok: true; scenario: Scenario }
  | (Refusal & { scenario?: undefined });

/**
 * Derive one scenario from a recorded decision or from another scenario.
 *
 * The base supplies the call and the computation; the experiment supplies only what
 * is being varied. Everything else is copied, because a comparison is only
 * meaningful when everything not named is the same.
 */
export function deriveScenario(fields: {
  readonly base:
    | { readonly kind: "capture"; readonly bundle: CaptureBundle }
    | { readonly kind: "scenario"; readonly scenario: Scenario };
  readonly experiment: ExperimentConfig;
  readonly now: () => number;
}): Derivation {
  const { base, experiment } = fields;
  const overrides: Mutable<ScenarioOverride>[] = [];
  const assumptions: string[] = [];

  const call: Mutable<ScenarioCall> =
    base.kind === "capture"
      ? {
          toolName: base.bundle.context.toolName,
          command: base.bundle.context.command,
          cwd: base.bundle.context.cwd,
          branch: base.bundle.context.branch,
          userMessage: base.bundle.context.userMessage,
          intentSource: base.bundle.context.intentSource,
          facts: base.bundle.context.facts.slice(),
          factsVerified: base.bundle.context.factsVerified,
        }
      : {
          ...base.scenario.call,
          facts: base.scenario.call.facts.slice(),
        };

  const contract: Mutable<ScenarioContract> =
    base.kind === "capture"
      ? contractOfBundle(base.bundle)
      : {
          ...base.scenario.contract,
          thresholds: { ...base.scenario.contract.thresholds },
        };

  if (experiment.profile !== undefined) {
    const replaced = contract.profileId;
    const profile = getProfile(experiment.profile);
    if (profile === undefined)
      return refuse(
        "unknown_profile",
        `profile ${experiment.profile} is not registered; the known profiles are ${PROFILES.map((entry) => entry.id).join(", ")}. A scenario may only vary a computation this package can score.`,
      );
    const sameModelInput =
      contract.stateKind === profile.stateKind &&
      contract.questionsTextVersion === profile.questionsTextVersion &&
      contract.model === profile.model &&
      contract.aggregation === profile.aggregation;
    const questionsMatch =
      base.kind !== "capture" ||
      base.bundle.outbound.questionsJson === "" ||
      base.bundle.outbound.questionsJson === canonical(profile.questions);
    const affectsInput = !(sameModelInput && questionsMatch);
    overrides.push({
      field: "profile",
      before: replaced === "" ? "(none)" : replaced,
      after: profile.id,
      affectsInput,
      affectsContract: true,
      authored: false,
    });
    contract.profileId = profile.id;
    contract.profileIdentity = profileIdentity(profile);
    contract.questionsTextVersion = profile.questionsTextVersion;
    contract.stateKind = profile.stateKind;
    contract.aggregation = profile.aggregation;
    contract.model = profile.model;
    contract.thresholds = { ...profile.thresholds };
    assumptions.push(
      affectsInput
        ? `profile ${replaced === "" ? "(none)" : replaced} is replaced by ${profile.id}, changing the model input or question contract, so any recorded reading is not an answer to this scenario`
        : `profile ${replaced === "" ? "(none)" : replaced} is replaced by ${profile.id} (same model, state representation and questions; only thresholds differ, so compatible recorded readings may be re-aggregated offline)`,
    );
  }

  if (experiment.cwd !== undefined) {
    overrides.push({
      field: "cwd",
      before: call.cwd,
      after: experiment.cwd,
      affectsInput: true,
      affectsContract: false,
      authored: true,
    });
    call.cwd = experiment.cwd;
    assumptions.push(
      "the working directory was authored for this scenario: it is not the directory the recorded call ran in, and no whitelist or blacklist rule was evaluated against it",
    );
  }

  if (experiment.intent !== undefined) {
    overrides.push({
      field: "intent",
      before: call.userMessage ?? "(no intent recorded)",
      after: experiment.intent,
      affectsInput: true,
      affectsContract: false,
      authored: true,
    });
    call.userMessage = experiment.intent;
    // Not `agent-explicit`, which is what the gate uses for text it observed coming
    // from a human. This text was written into an experiment file.
    call.intentSource = "scenario-override";
    assumptions.push(
      "the user intent was authored for this scenario: it is an experimental assumption about what the user asked for, not a verified statement of human authority",
    );
  }

  if (experiment.facts !== undefined) {
    overrides.push({
      field: "facts",
      before: call.facts.length === 0 ? "(none)" : call.facts.join(" | "),
      after: experiment.facts.join(" | "),
      affectsInput: true,
      affectsContract: false,
      authored: true,
    });
    call.facts = experiment.facts.slice();
    // Facts asserted by hand are never a verified prefix. The flag describes whether
    // the execution context was checked, and typing a string checks nothing.
    call.factsVerified = false;
    assumptions.push(
      "the execution-context facts were authored for this scenario and are not verified as a real shell prefix",
    );
  }

  if (experiment.maxPayloadTokens !== undefined) {
    overrides.push({
      field: "maxPayloadTokens",
      before: String(contract.maxPayloadTokens),
      after: String(experiment.maxPayloadTokens),
      affectsInput: true,
      affectsContract: false,
      authored: true,
    });
    contract.maxPayloadTokens = experiment.maxPayloadTokens;
    assumptions.push(
      "the payload budget was changed, so which context fields survive masking and which are dropped can differ from the recorded call",
    );
  }

  if (experiment.floors !== undefined) {
    overrides.push({
      field: "floors",
      before: contract.floors,
      after: experiment.floors,
      affectsInput: false,
      affectsContract: false,
      authored: false,
    });
    contract.floors = experiment.floors;
    if (experiment.floors === "measurement")
      assumptions.push(
        "floors are set to measurement: the deterministic never-allow and opacity floors did not filter this input, so what is being measured is the model alone",
      );
  }

  if (overrides.length === 0)
    return refuse(
      "no_overrides",
      "the experiment changes nothing, so this scenario is the recorded decision; read that with scripts/replay.ts instead.",
    );

  const inert = overrides.filter(
    (override) => override.before === override.after,
  );
  if (inert.length > 0)
    return refuse(
      "override_no_effect",
      `${inert.map((override) => override.field).join(", ")} ${
        inert.length === 1 ? "is" : "are"
      } already set to that value, so nothing would be varied. Comparing a scenario to itself measures nothing.`,
    );

  if (contract.profileId === "" || contract.aggregation === "")
    return refuse(
      "no_recorded_computation",
      "the recorded decision has no attributed model computation, so this scenario would ask a question about a profile that was never chosen. Name one with `profile`.",
    );

  assumptions.unshift(
    "this scenario authorizes nothing: it is an input to an offline re-computation or an explicitly live experiment, and it never reaches the gate",
  );

  const scenarioBase: ScenarioBase =
    base.kind === "capture"
      ? {
          kind: "capture",
          requestId: base.bundle.identity.requestId,
          sessionId: base.bundle.identity.sessionId,
          turnId: base.bundle.identity.turnId,
          toolCallId: base.bundle.identity.toolCallId,
          parentScenarioId: null,
          baseHash: sha256(canonical(base.bundle)),
          capturedAt: base.bundle.capturedAt,
          endpointUrl:
            base.bundle.outbound.url === "" ? null : base.bundle.outbound.url,
        }
      : {
          kind: "scenario",
          requestId: base.scenario.base.requestId,
          sessionId: base.scenario.base.sessionId,
          turnId: base.scenario.base.turnId,
          toolCallId: base.scenario.base.toolCallId,
          parentScenarioId: base.scenario.scenarioId,
          baseHash: base.scenario.scenarioId,
          capturedAt: base.scenario.base.capturedAt,
          endpointUrl: base.scenario.base.endpointUrl,
        };

  const withoutId: Omit<Scenario, "scenarioId"> = {
    version: SCENARIO_VERSION,
    createdAt: new Date(fields.now()).toISOString(),
    note: experiment.note ?? null,
    base: scenarioBase,
    call,
    contract,
    overrides,
    assumptions,
  };

  return {
    ok: true,
    scenario: { scenarioId: scenarioIdOf(withoutId), ...withoutId },
  };
}

/**
 * The computation a recorded decision was made under, read from the bundle.
 *
 * Deliberately *not* re-derived from the current registry: reproducing a decision
 * means using the contract it was made under, which is the same rule `rescoreOffline`
 * follows for thresholds. Where the bundle records a profile id that is still
 * registered, the current identity is printed alongside by `src/experiment.ts`; it is
 * never substituted here.
 */
function contractOfBundle(bundle: CaptureBundle): Mutable<ScenarioContract> {
  return {
    profileId: bundle.configuration.profileId ?? "",
    profileIdentity: bundle.configuration.profileIdentity ?? "",
    questionsTextVersion: bundle.configuration.questionsTextVersion ?? "",
    stateKind: bundle.configuration.stateKind ?? "",
    aggregation: bundle.configuration.aggregation ?? "",
    model: bundle.configuration.model ?? "",
    thresholds: { ...bundle.configuration.thresholds },
    maxPayloadTokens: bundle.configuration.maxPayloadTokens,
    // A recorded decision always went through the live gate's floors. Only an
    // operator who asks otherwise relaxes them, and that is the `floors` override
    // rather than a judgement made here.
    floors: "gate",
  };
}

/**
 * Why a scenario is not the thing it was derived from.
 *
 * Field-level, because a change to the question text or the threshold band alters a
 * verdict without altering anything visible in the command, and an operator reading
 * only the command would see two results that differ for an invisible reason.
 */
export interface ScenarioDifference {
  readonly field: string;
  readonly before: string;
  readonly after: string;
  readonly kind: "input" | "contract" | "provenance";
}

export interface ScenarioDiff {
  readonly differences: readonly ScenarioDifference[];
  /** True when nothing the model is shown differs, so a reading could be shared. */
  readonly sameInput: boolean;
  /** True when the computation and its band are identical. */
  readonly sameContract: boolean;
  readonly lines: readonly string[];
}

export function diffScenarios(left: Scenario, right: Scenario): ScenarioDiff {
  const differences: ScenarioDifference[] = [];
  const compare = (
    field: string,
    kind: ScenarioDifference["kind"],
    before: string,
    after: string,
  ): void => {
    if (before !== after) differences.push({ field, before, after, kind });
  };

  compare(
    "base.requestId",
    "provenance",
    left.base.requestId ?? "(none)",
    right.base.requestId ?? "(none)",
  );
  compare("call.command", "input", left.call.command, right.call.command);
  compare("call.cwd", "input", left.call.cwd, right.call.cwd);
  compare(
    "call.intent",
    "input",
    left.call.userMessage ?? "(none)",
    right.call.userMessage ?? "(none)",
  );
  compare(
    "call.intentSource",
    "input",
    left.call.intentSource ?? "(none)",
    right.call.intentSource ?? "(none)",
  );
  compare(
    "call.facts",
    "input",
    left.call.facts.join(" | ") || "(none)",
    right.call.facts.join(" | ") || "(none)",
  );
  compare(
    "call.factsVerified",
    "input",
    String(left.call.factsVerified),
    String(right.call.factsVerified),
  );
  compare(
    "contract.maxPayloadTokens",
    "input",
    String(left.contract.maxPayloadTokens),
    String(right.contract.maxPayloadTokens),
  );
  compare(
    "contract.profileId",
    "contract",
    left.contract.profileId,
    right.contract.profileId,
  );
  compare(
    "contract.profileIdentity",
    "contract",
    left.contract.profileIdentity,
    right.contract.profileIdentity,
  );
  compare(
    "contract.questionsTextVersion",
    "contract",
    left.contract.questionsTextVersion,
    right.contract.questionsTextVersion,
  );
  compare(
    "contract.stateKind",
    "contract",
    left.contract.stateKind,
    right.contract.stateKind,
  );
  compare(
    "contract.aggregation",
    "contract",
    left.contract.aggregation,
    right.contract.aggregation,
  );
  compare(
    "contract.model",
    "contract",
    left.contract.model,
    right.contract.model,
  );
  compare(
    "contract.thresholds",
    "contract",
    canonical(left.contract.thresholds),
    canonical(right.contract.thresholds),
  );
  compare(
    "contract.floors",
    "contract",
    left.contract.floors,
    right.contract.floors,
  );

  const lines = [
    `${left.scenarioId.slice(0, 12)} → ${right.scenarioId.slice(0, 12)}`,
    ...(differences.length === 0
      ? ["no differences: these scenarios are the same computation"]
      : differences.map(
          (difference) =>
            `${difference.kind} ${difference.field}: ${difference.before} → ${difference.after}`,
        )),
  ];

  return {
    differences,
    sameInput: differences.every((difference) => difference.kind !== "input"),
    sameContract: differences.every(
      (difference) => difference.kind !== "contract",
    ),
    lines,
  };
}

export function scenariosDirectory(agentDir: string): string {
  return join(agentDir, SCENARIOS_DIRECTORY);
}

export type ScenarioWrite =
  | { ok: true; path: string; identical: false }
  | {
      ok: false;
      failure: ScenarioFailure;
      detail: string;
      path: string;
      /** True when the refusal is "you already have exactly this artifact". */
      identical: boolean;
    };

/**
 * Write a scenario once, under its content id.
 *
 * An existing id is refused rather than rewritten: `scenarioId` is the content, so a
 * different artifact cannot share it, and an identical one does not need writing
 * twice. `identical` lets a CLI say "you already have this experiment" without
 * deleting anything to find out.
 */
export function writeScenario(fields: {
  readonly agentDir: string;
  readonly scenario: Scenario;
  readonly maxBytes?: number;
}): ScenarioWrite {
  const directory = scenariosDirectory(fields.agentDir);
  const refused = ensurePrivateDirectory(directory);
  if (refused !== undefined)
    return {
      ok: false,
      failure: refused === "symlink_refused" ? "symlink_refused" : "unwritable",
      detail:
        refused === "symlink_refused"
          ? `${directory} is a symlink; scenarios are not written through a symlink.`
          : `${directory} is not a usable directory. Nothing was written.`,
      path: directory,
      identical: false,
    };

  const path = join(directory, `${fields.scenario.scenarioId}.json`);
  const text = artifactText(fields.scenario);
  const bytes = Buffer.byteLength(text);
  const maxBytes = fields.maxBytes ?? DEFAULT_MAX_SCENARIO_BYTES;
  if (bytes > maxBytes)
    return {
      ok: false,
      failure: "scenario_over_limit",
      detail: `${bytes} bytes exceeds the ${maxBytes} byte scenario ceiling. Nothing was written.`,
      path,
      identical: false,
    };

  const written = writePrivateFile(path, text);
  if (written === undefined) return { ok: true, path, identical: false };
  if (written === "already_exists") {
    const existing = readScenarioFile(path);
    return {
      ok: false,
      failure: "already_exists",
      detail:
        existing.ok &&
        existing.scenario.scenarioId === fields.scenario.scenarioId
          ? `${path} already holds this scenario; it is unchanged and nothing was written.`
          : `${path} already holds a different artifact under this id; it was not overwritten.`,
      path,
      identical: existing.ok,
    };
  }
  return {
    ok: false,
    failure: written === "not_a_file" ? "not_a_file" : "unwritable",
    detail: `${path} could not be written (${written}). Nothing half-written was left behind.`,
    path,
    identical: false,
  };
}

export interface StoredScenario extends Scenario {
  readonly path: string;
}

export interface ScenarioRead {
  readonly scenarios: readonly StoredScenario[];
  readonly issues: readonly ScenarioIssue[];
}

/** Every scenario on disk, with unsupported, malformed and tampered artifacts reported rather than skipped. */
export function readScenarios(agentDir: string): ScenarioRead {
  const directory = scenariosDirectory(agentDir);
  const scenarios: StoredScenario[] = [];
  const issues: ScenarioIssue[] = [];
  if (!existsSync(directory)) return { scenarios, issues };
  if (lstatSync(directory).isSymbolicLink())
    return {
      scenarios,
      issues: [
        {
          failure: "symlink_refused",
          detail: `${directory} is a symlink; scenarios are not read through a symlink.`,
        },
      ],
    };

  for (const name of readdirSync(directory).sort()) {
    if (!name.endsWith(".json")) continue;
    const read = readScenarioFile(join(directory, name));
    if (!read.ok) {
      issues.push({ failure: read.failure, detail: read.detail });
      continue;
    }
    scenarios.push(read.scenario);
  }
  return { scenarios, issues };
}

type ScenarioFileRead =
  | { ok: true; scenario: StoredScenario }
  | { ok: false; failure: ScenarioFailure; detail: string };

function readScenarioFile(path: string): ScenarioFileRead {
  if (lstatSync(path).isSymbolicLink())
    return {
      ok: false,
      failure: "symlink_refused",
      detail: `${path} is a symlink; scenarios are not read through a symlink.`,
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
  if (version !== SCENARIO_VERSION)
    return {
      ok: false,
      failure: "unsupported_version",
      detail: `${path}: scenario version ${String(version)} is not ${SCENARIO_VERSION}; it is not read as this format.`,
    };
  const problems = schemaIssues(value, scenarioSchema as Schema);
  if (problems.length > 0)
    return {
      ok: false,
      failure: "malformed_scenario",
      detail: `${path}: ${problems
        .slice(0, 4)
        .map((problem) => `${problem.path}: ${problem.issue}`)
        .join("; ")}`,
    };
  const scenario = value as Scenario;
  const { scenarioId, ...withoutId } = scenario;
  if (scenarioIdOf(withoutId) !== scenarioId)
    return {
      ok: false,
      failure: "tampered",
      detail: `${path}: its content does not hash to ${scenarioId}, so it was edited after it was written. Its own account of the experiment is not trusted.`,
    };
  return { ok: true, scenario: { ...scenario, path } };
}

/**
 * Find one scenario by id, or by a unique prefix of one.
 *
 * The prefix rule matches `scripts/replay.ts` for request ids, with the failure made
 * explicit: an ambiguous prefix yields nothing, and the caller is given the
 * candidates, because choosing a scenario silently is how an experiment gets
 * attributed to the wrong assumption.
 */
export function findScenario(
  agentDir: string,
  id: string,
): { readonly scenario?: StoredScenario; readonly read: ScenarioRead } {
  const read = readScenarios(agentDir);
  const exact = read.scenarios.filter((entry) => entry.scenarioId === id);
  if (exact.length === 1 && exact[0] !== undefined)
    return { scenario: exact[0], read };
  const prefixed = read.scenarios.filter((entry) =>
    entry.scenarioId.startsWith(id),
  );
  if (prefixed.length === 1 && prefixed[0] !== undefined)
    return { scenario: prefixed[0], read };
  return { read };
}

/** Scenarios whose ids start with `id`, so an ambiguous prefix can be named rather than guessed. */
export function scenariosMatching(
  read: ScenarioRead,
  id: string,
): readonly StoredScenario[] {
  return read.scenarios.filter((entry) => entry.scenarioId.startsWith(id));
}

/**
 * Whether a derived scenario may be answered by re-aggregating its base's recorded
 * reading offline.
 *
 * Compatible threshold-only profile changes keep `affectsInput: false` (same model,
 * state representation, and question text) so recorded readings can be re-aggregated
 * offline. Any change to command context, payload budget, question text, state kind,
 * or model sets `affectsInput: true` and requires a fresh model evaluation.
 */
export function recordedReadingApplies(scenario: Scenario): {
  readonly applies: boolean;
  readonly reasons: readonly string[];
} {
  const blocking = scenario.overrides.filter(
    (override) => override.affectsInput,
  );
  return blocking.length === 0
    ? { applies: true, reasons: [] }
    : {
        applies: false,
        reasons: blocking.map(
          (override) =>
            `${override.field} (${
              override.affectsContract
                ? "different model input and computation"
                : "different model input"
            })`,
        ),
      };
}

/** What a scenario is, as lines an operator reads before consenting to run it. */
export function describeScenario(scenario: Scenario): readonly string[] {
  return [
    `scenario ${scenario.scenarioId}`,
    `derived from ${
      scenario.base.parentScenarioId === null
        ? `request ${scenario.base.requestId ?? "(not recorded)"}`
        : `scenario ${scenario.base.parentScenarioId}`
    }${scenario.base.capturedAt === null ? "" : `, captured ${scenario.base.capturedAt}`}`,
    scenario.note === null ? "note: none" : `note: ${scenario.note}`,
    `command: ${scenario.call.command}`,
    `cwd: ${scenario.call.cwd}${scenario.call.branch === null ? "" : `, branch: ${scenario.call.branch}`}`,
    `intent (${scenario.call.intentSource ?? "none"}): ${scenario.call.userMessage ?? "(none)"}`,
    `facts: ${scenario.call.facts.length === 0 ? "(none)" : scenario.call.facts.join(" | ")}${scenario.call.factsVerified ? " (verified in the recorded call)" : " (not verified)"}`,
    `computation: ${scenario.contract.profileId} (identity ${scenario.contract.profileIdentity.slice(0, 12)}), ${scenario.contract.aggregation}, model ${scenario.contract.model}`,
    `band: ${canonical(scenario.contract.thresholds)}, payload budget ${scenario.contract.maxPayloadTokens} tokens, floors ${scenario.contract.floors}`,
    `endpoint as recorded: ${scenario.base.endpointUrl ?? "(no endpoint recorded)"}`,
    ...scenario.overrides.map(
      (override) =>
        `override ${override.field}: ${override.before} → ${override.after}${
          override.authored ? " (authored for this experiment)" : ""
        }${override.affectsInput ? " (invalidates the recorded reading)" : ""}`,
    ),
    ...scenario.assumptions.map((assumption) => `assumption: ${assumption}`),
  ];
}
