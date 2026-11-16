/**
 * The outbound request: one shape, one serializer, and byte-exact comparison.
 *
 * The wire contract is `POST <baseUrl><path>` with `{ model, state, questions }`.
 * Exactly one function serializes that object, so the bytes a capture records are
 * the bytes the transport was handed — not a re-serialization that happens to look
 * the same.
 *
 * A replay reads `state` and `questions` **out of the captured payload** rather
 * than rebuilding them from whatever the profile says today. Reconstruction then
 * rebuilds from the recorded context and reports whether the bytes agree:
 *
 * - `exact` — the same bytes. The endpoint really saw this.
 * - `not_reproducible` — the capture does not carry what the build needs, or the
 *   identity it was produced under is not the identity configured now (profile,
 *   model, state representation, question text). No payload is claimed.
 * - `differs` — bytes were built and they are not what was sent. Reported with
 *   lengths and the first differing offset, never silently repaired.
 *
 * Nothing here contacts an endpoint. Text-only reconstruction has no transport at
 * all, and reusing a reading across a changed question, state or model is refused
 * here rather than discovered downstream.
 */

import {
  canonical,
  getProfile,
  profileIdentity,
  type StateKind,
} from "./profile.js";
import { buildRequestPayload, type MaskShape } from "./state.js";

/** Path the profiles pin. Stored with a capture so a replay can name the endpoint. */
export const WIRE_PATH = "/v1/systemone";

/** The shape the endpoint reads. Key order is part of the wire contract. */
export interface WirePayload {
  readonly model: string;
  readonly state: unknown;
  readonly questions: unknown;
}

export interface StoredOutbound {
  readonly url: string;
  /** The JSON the transport received, byte-for-byte. */
  readonly payloadJson: string;
  readonly payloadBytes: number;
  readonly stateKind: StateKind;
  readonly model: string;
  readonly profileId: string;
  readonly profileIdentity: string;
  /** Question text as sent, canonically. Kept so text drift is detected, not absorbed. */
  readonly questionsJson: string;
  readonly questionsTextVersion: string;
  /** Payload budget the request was built under. A different budget is a different computation. */
  readonly maxPayloadTokens: number;
  /**
   * True when the transport was never handed these bytes — a floor, budget,
   * breaker or queue exit, or a cancellation before the send. There is no reading
   * to explain and nothing to replay.
   */
  readonly notSent: boolean;
}

/**
 * What the endpoint was asked about, unmasked.
 *
 * The outbound payload holds masked text; this holds what Pi supplied. Keeping the
 * two separate is what lets a capture show the difference rather than hide it, and
 * it is the reason capture is opt-in and private — see `src/capture.ts`.
 */
export interface ModelContextSnapshot {
  readonly toolName: string;
  readonly command: string;
  readonly cwd: string;
  readonly branch: string | null;
  /** Raw intent as the operator wrote it; null when it was never observed. */
  readonly userMessage: string | null;
  /** How the intent text is known, or null when there is no attribution to make. */
  readonly intentSource: string | null;
  /** Execution-context facts, as verified against the prefix that was sent. */
  readonly facts: readonly string[];
  /** False when the sent prefix could not be verified as a real prefix. */
  readonly factsVerified: boolean;
  /** Credential shapes the outbound text replaced, so the masking is visible. */
  readonly maskedShapes: readonly MaskShape[];
}

export type ParseFailure =
  | "payload_unparseable"
  | "payload_not_object"
  | "payload_keys_unexpected"
  | "payload_model_missing";

export type PayloadReading =
  | { readonly ok: true; readonly payload: WirePayload }
  | { readonly ok: false; readonly failure: ParseFailure };

export function payloadBytes(text: string): number {
  return new TextEncoder().encode(text).length;
}

/** The serializer the transport uses: insertion order, no whitespace. */
export function wirePayloadJson(payload: WirePayload): string {
  return JSON.stringify(payload);
}

/** The payload object the transport is handed. Same object, same bytes. */
export function wirePayloadOf(built: WirePayload): WirePayload {
  return built;
}

export function readStoredPayload(payloadJson: string): PayloadReading {
  let value: unknown;
  try {
    value = JSON.parse(payloadJson);
  } catch {
    return { ok: false, failure: "payload_unparseable" };
  }
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return { ok: false, failure: "payload_not_object" };
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);
  if (
    keys.length !== 3 ||
    !keys.includes("model") ||
    !keys.includes("state") ||
    !keys.includes("questions")
  )
    return { ok: false, failure: "payload_keys_unexpected" };
  if (typeof record.model !== "string" || record.model.length === 0)
    return { ok: false, failure: "payload_model_missing" };
  return {
    ok: true,
    payload: {
      model: record.model,
      state: record.state,
      questions: record.questions,
    },
  };
}

/** What the capture's configuration says the request was, attributed to a profile. */
export interface CaptureIdentity {
  readonly profileId: string;
  readonly profileIdentity: string;
  readonly questionsTextVersion: string;
  readonly stateKind: StateKind;
  readonly model: string;
}

export interface Reconstruction {
  readonly payloadJson: string;
  readonly payloadBytes: number;
  readonly maskedShapes: readonly MaskShape[];
  /** What the budget ladder removed, in removal order. Empty means nothing was lost. */
  readonly dropped: readonly string[];
  readonly tokensEstimate: number;
}

/**
 * Rebuild the outbound bytes for a captured request from the recorded context.
 *
 * Uses the captured model, state representation, question text and payload budget,
 * because those four define the computation the reading belongs to. `undefined`
 * means the recorded context no longer fits that budget, so the original request
 * cannot be rebuilt — which is reported, not approximated.
 */
export function reconstructOutbound(
  stored: StoredOutbound,
  context: ModelContextSnapshot,
): Reconstruction | undefined {
  const reading = readStoredPayload(stored.payloadJson);
  if (!reading.ok) return undefined;
  const built = buildRequestPayload({
    stateKind: stored.stateKind,
    model: stored.model,
    questions: reading.payload.questions,
    maxPayloadTokens: stored.maxPayloadTokens,
    toolName: context.toolName,
    command: context.command,
    cwd: context.cwd,
    ...(context.branch === null ? {} : { branch: context.branch }),
    ...(context.userMessage === null
      ? {}
      : { userMessage: context.userMessage }),
    ...(context.facts.length === 0 ? {} : { facts: context.facts }),
  });
  if (built.overBudget) return undefined;
  const payloadJson = wirePayloadJson(built.payload);
  return {
    payloadJson,
    payloadBytes: payloadBytes(payloadJson),
    maskedShapes: built.maskedShapes,
    dropped: built.dropped,
    tokensEstimate: built.tokensEstimate,
  };
}

export type OutboundDifference =
  | "not_captured"
  | "not_sent"
  | "payload_unparseable"
  | "payload_not_object"
  | "payload_keys_unexpected"
  | "payload_model_missing"
  | "profile_unknown"
  | "profile_identity_mismatch"
  | "state_kind_mismatch"
  | "model_identity_mismatch"
  | "questions_mismatch"
  | "questions_text_version_mismatch"
  | "context_over_budget"
  | "payload_differs";

/**
 * Non-blocking facts about a comparison.
 *
 * The captured bytes still mean what they meant; these say how today's
 * configuration differs from the one that produced them.
 */
export type OutboundNote =
  | "budget_changed_since_capture"
  | "config_revision_changed_since_capture";

export interface OutboundEquality {
  readonly outcome: "exact" | "not_reproducible" | "differs";
  readonly differences: readonly OutboundDifference[];
  readonly notes: readonly OutboundNote[];
  /** Set when bytes were built and compared. */
  readonly reconstructedJson?: string;
  readonly reconstructedBytes?: number;
  readonly persistedBytes?: number;
  /** First character index where the two payloads diverge, when both exist. */
  readonly firstDifference?: number;
  /** Safe to display: names what did not match, never echoes raw context. */
  readonly detail: string;
}

export interface CompareInput {
  readonly persisted: StoredOutbound | undefined;
  /** The capture's own attribution, checked against the profile configured now. */
  readonly captured: CaptureIdentity;
  readonly context: ModelContextSnapshot;
  /** The profile configured now. Used for comparison, never substituted in. */
  readonly currentProfileId: string;
  readonly notes?: readonly OutboundNote[];
}

/**
 * Compare a reconstructed outbound with the persisted one.
 *
 * The captured question text is used verbatim; a profile that has since changed is
 * reported as a mismatch and never substituted into an old capture. That is what
 * keeps an incompatible reading from being reused as though it were current.
 */
export function compareOutbound(input: CompareInput): OutboundEquality {
  const notes = input.notes ?? [];
  const persisted = input.persisted;
  const refuse = (
    differences: readonly OutboundDifference[],
    detail: string,
    persistedBytes?: number,
  ): OutboundEquality => ({
    outcome: "not_reproducible",
    differences,
    notes,
    ...(persistedBytes === undefined ? {} : { persistedBytes }),
    detail,
  });

  if (!persisted)
    return refuse(
      ["not_captured"],
      "No outbound was captured for this decision, so nothing can be reconstructed. Evidence capture is opt-in.",
    );
  if (persisted.notSent)
    return refuse(
      ["not_sent"],
      "These bytes were never handed to the transport — the request was refused locally — so there is no outbound to replay and no endpoint reading to re-score.",
      persisted.payloadBytes,
    );

  const reading = readStoredPayload(persisted.payloadJson);
  if (!reading.ok)
    return refuse(
      [reading.failure],
      `The captured payload is not a valid outbound request (${reading.failure}). Its bytes are recorded as sent; nothing is re-derived from them.`,
      persisted.payloadBytes,
    );

  const differences: OutboundDifference[] = [];
  const profile = getProfile(input.currentProfileId);
  if (!profile) differences.push("profile_unknown");
  else {
    if (profileIdentity(profile) !== input.captured.profileIdentity)
      differences.push("profile_identity_mismatch");
    if (profile.stateKind !== input.captured.stateKind)
      differences.push("state_kind_mismatch");
    if (profile.model !== input.captured.model)
      differences.push("model_identity_mismatch");
    if (profile.questionsTextVersion !== input.captured.questionsTextVersion)
      differences.push("questions_text_version_mismatch");
  }
  if (canonical(profile?.questions) !== persisted.questionsJson)
    differences.push("questions_mismatch");
  if (persisted.model !== input.captured.model)
    differences.push("model_identity_mismatch");
  if (reading.payload.model !== persisted.model)
    differences.push("model_identity_mismatch");

  if (differences.length > 0)
    return refuse(
      differences,
      `The capture cannot be replayed against the current configuration: ${differences.join(", ")}. Its recorded bytes remain what was sent; no substitute request is claimed.`,
      persisted.payloadBytes,
    );

  const rebuilt = reconstructOutbound(persisted, input.context);
  if (rebuilt === undefined)
    return refuse(
      ["context_over_budget"],
      `The recorded context no longer fits the ${persisted.maxPayloadTokens}-token payload budget the capture was built under, so the original request cannot be rebuilt.`,
      persisted.payloadBytes,
    );

  if (rebuilt.payloadJson === persisted.payloadJson)
    return {
      outcome: "exact",
      differences: [],
      notes,
      reconstructedJson: rebuilt.payloadJson,
      reconstructedBytes: persisted.payloadBytes,
      persistedBytes: persisted.payloadBytes,
      detail:
        "Reconstructed outbound equals the captured outbound, byte for byte." +
        (notes.length > 0 ? ` Note: ${notes.join(", ")}.` : ""),
    };

  let first = 0;
  while (
    first <
      Math.min(rebuilt.payloadJson.length, persisted.payloadJson.length) &&
    rebuilt.payloadJson[first] === persisted.payloadJson[first]
  )
    first += 1;
  return {
    outcome: "differs",
    differences: ["payload_differs"],
    notes,
    reconstructedJson: rebuilt.payloadJson,
    reconstructedBytes: rebuilt.payloadBytes,
    persistedBytes: persisted.payloadBytes,
    firstDifference: first,
    detail:
      `Reconstructed payload differs from the captured one at character ${first} ` +
      `(${rebuilt.payloadBytes} bytes rebuilt vs ${persisted.payloadBytes} captured). The capture is what was sent; the reconstruction is not claimed as authoritative.`,
  };
}
