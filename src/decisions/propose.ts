/**
 * Ask the Decisions Model about one already-snapshotted call.
 *
 * Ordering is fixed and every early exit is a `defer` with a distinct reason
 * code, so a record can explain why the model had nothing to say:
 *
 * 1. cancelled → `cancelled`
 * 2. never-allow floor or non-visible call → `floor_never_allow` /
 *    `not_wholly_visible`; the endpoint is not called, and a floor is never an
 *    auto-allow
 * 3. payload over budget → `state_over_budget` (the call is not sent in pieces)
 * 4. operational bounds → `breaker_open`, `probe_in_flight`, `queue_full`,
 *    `queue_wait` (the endpoint is not contacted; nothing here can approve)
 * 5. endpoint failure → `endpoint_<kind>`, or `cancelled` if the caller went
 *    away mid-send
 * 6. aggregation → `allow` / `deny` / `defer`
 *
 * Every one of these bounds is a limiter, breaker or budget decision, never a
 * safety verdict: the human still decides, and deterministic rules and floors
 * ran before any of them.
 *
 * A dropped context field means the model is missing the evidence the
 * `authorized` question needs, so an `allow` is downgraded to `defer`: material
 * information loss is always human review, never a model approval.
 *
 * Returned proposals are frozen. This module has no way to run anything; it
 * produces a proposal object and nothing else.
 */

import { aggregate } from "./aggregate.js";
import {
  type BreakerDecision,
  type BreakerSnapshot,
  type CircuitBreaker,
  outcomeFor,
} from "./breaker.js";
import {
  aggregateChoice,
  type DecisionLabel,
  decisionLabelPhrase,
} from "./choice.js";
import { floorRefusal, opaqueRefusal } from "./floor.js";
import {
  type EndpointLimiter,
  type LimiterSnapshot,
  QueueError,
} from "./limiter.js";
import {
  payloadBytes,
  type StoredOutbound,
  wirePayloadJson,
} from "./outbound.js";
import {
  type ChoiceThresholds,
  canonical,
  type DecisionProfile,
  getProfile,
  type MinruleThresholds,
  profileIdentity,
} from "./profile.js";
import type { MaskShape } from "./state.js";
import { buildRequestPayload } from "./state.js";
import {
  type AskOptions,
  askSystemOne,
  EndpointError,
  type Transport,
  type Usage,
} from "./systemone.js";

export interface ProposalOutbound {
  readonly url: string;
  /** Serialized exactly as the transport received it. Empty when nothing was built. */
  readonly payloadJson: string;
  readonly payloadBytes: number;
  /** True when the bytes were handed to the transport, whatever came back. */
  readonly attempted: boolean;
  /** True when the transport never received these bytes, so there is nothing to replay. */
  readonly notSent: boolean;
  /** Credential shapes the outbound text replaced. The raw context is unchanged. */
  readonly maskedShapes: readonly MaskShape[];
  /** Budget the request was built under. A different budget is a different computation. */
  readonly maxPayloadTokens: number;
  /**
   * Question text as sent, serialized canonically.
   *
   * Kept verbatim so a replay can detect question drift instead of silently
   * substituting whatever its profile carries now. Empty when nothing was built.
   */
  readonly questionsJson: string;
}

/**
 * Everything a capture needs to attribute a reading, so a later comparison can
 * say which computation produced it and refuse to reuse it under another one.
 */
export interface ProposalAttribution {
  readonly profileId: string;
  readonly profileIdentity: string;
  readonly questionsTextVersion: string;
  readonly stateKind: string;
  readonly model: string;
}

/**
 * What the outbound text was built from, unmasked.
 *
 * The payload holds masked text; this holds what Pi supplied, so a capture can
 * show the difference between the two rather than hide it. `userMessage` and
 * `intentSource` are raw operator intent, which is why capture is opt-in, private,
 * and never exported by the label tool.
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
  /** Execution-context facts, in the order they were sent. */
  readonly facts: readonly string[];
  /** False when the sent prefix could not be verified as a real prefix. */
  readonly factsVerified: boolean;
  /** Credential shapes the outbound text replaced, so the masking is visible. */
  readonly maskedShapes: readonly MaskShape[];
}

export interface ModelCallInput {
  readonly command: string;
  readonly cwd: string;
  readonly toolName: string;
  readonly branch?: string | undefined;
  readonly userMessage?: string | undefined;
  readonly facts?: readonly string[] | undefined;
  /**
   * Whether the execution-context prefix Pi handed the judge was verified against
   * the invocation. Reported on the proposal, so evidence can say whether the facts
   * the endpoint was shown were verified or merely asserted.
   */
  readonly factsVerified?: boolean | undefined;
}

export interface ModelSettings {
  readonly profile: DecisionProfile;
  readonly baseUrl: string;
  readonly timeoutMs: number;
  readonly maxPayloadTokens: number;
}

/**
 * Operational bounds shared by every request to one endpoint. They decide
 * whether a request may be attempted at all; they never decide safety, and a
 * refusal here is a `defer` that still reaches a human.
 */
export interface EndpointControls {
  readonly limiter: EndpointLimiter;
  readonly breaker: CircuitBreaker;
}

export interface ModelDeps {
  readonly transport?: Transport;
  readonly now?: () => number;
  readonly settings: () => ModelSettings;
  /**
   * `enforce` (default) is the shipped gate: a floor hit is never sent to the
   * model. `measurement` skips floors so a comparison measures the model rather
   * than the floors in front of it. Only the live gate uses `enforce`.
   */
  readonly floors?: "enforce" | "measurement";
  /** Absent means unbounded (offline comparison only); the live gate always supplies it. */
  readonly controls?: EndpointControls;
}

export type ProposalKind = "allow" | "deny" | "defer";

export interface ModelProposal {
  readonly kind: ProposalKind;
  /**
   * True only when the endpoint answered and its reading was interpreted. Every
   * pre-send exit (floor, budget, breaker, queue, cancellation) and every
   * transport failure is `false`, so a caller can tell "the model disagreed"
   * from "the model never spoke" instead of inferring it from a reason code.
   */
  readonly answered: boolean;
  readonly reasonCode: string;
  /** One sentence, display-safe: no endpoint bodies and no credentials. */
  readonly reason: string;
  readonly profileId: string;
  readonly profileIdentity: string;
  readonly questionsTextVersion: string;
  readonly stateKind: string;
  readonly aggregation: string;
  readonly thresholds: MinruleThresholds | ChoiceThresholds;
  readonly model: string;
  /** Only set when the endpoint's reported identity was verified equal. */
  readonly servedModel?: string;
  readonly latencyMs: number;
  readonly dropped: readonly string[];
  readonly tokensEstimate?: number;
  /** Endpoint accounting, when the endpoint reported it. Never a budget. */
  readonly usage?: Usage;
  /**
   * The outbound request this attempt produced, and whether it reached the
   * transport.
   *
   * Recorded per attempt, from the payload actually handed to the transport — not
   * re-derived afterwards. `attempted` is false for every pre-transport exit (floor,
   * budget, breaker, queue, cancellation before build), so a capture can tell "the
   * model was never shown this" from "the model was shown this and said nothing
   * useful". A response discarded after the send is `attempted: true`: the endpoint
   * did read those bytes.
   */
  readonly outbound: ProposalOutbound;
  /** Execution-context facts as shown to the endpoint, in the order sent. */
  readonly facts: readonly string[];
  /** False when the sent prefix could not be verified as a real prefix. */
  readonly factsVerified: boolean;
  /** Operational state at the moment of the attempt, for diagnosis. */
  readonly breaker?: BreakerSnapshot;
  /** Queue occupancy at the moment of the attempt, for diagnosis. */
  readonly queue?: LimiterSnapshot;
  /** This proposal came from a concurrent identical computation. */
  readonly shared?: boolean;
  readonly readings?: Readonly<Record<string, number>>;
  readonly choices?: Readonly<Record<string, string>>;
}

export interface ProfileIdentityFields {
  readonly profileId: string;
  readonly profileIdentity: string;
  readonly questionsTextVersion: string;
  readonly stateKind: string;
  readonly aggregation: string;
  readonly model: string;
  readonly thresholds: MinruleThresholds | ChoiceThresholds;
}

export interface ModelJudge {
  propose(input: ModelCallInput, signal?: AbortSignal): Promise<ModelProposal>;
  /** The pinned profile this judge would use, for records and comparisons. */
  identity(): ProfileIdentityFields;
}

type ProposalFields = Pick<ModelProposal, "kind" | "reasonCode" | "reason"> &
  Partial<
    Pick<
      ModelProposal,
      | "latencyMs"
      | "dropped"
      | "tokensEstimate"
      | "readings"
      | "choices"
      | "servedModel"
      | "answered"
      | "usage"
      | "breaker"
      | "queue"
      | "shared"
      | "outbound"
      | "facts"
      | "factsVerified"
    >
  >;

function frozen(
  settings: ModelSettings,
  fields: ProposalFields,
): ModelProposal {
  const profile = settings.profile;
  return Object.freeze({
    answered: false,
    profileId: profile.id,
    profileIdentity: profileIdentity(profile),
    questionsTextVersion: profile.questionsTextVersion,
    stateKind: profile.stateKind,
    aggregation: profile.aggregation,
    thresholds: profile.thresholds,
    model: profile.model,
    latencyMs: 0,
    dropped: [],
    facts: [],
    factsVerified: false,
    // Nothing was built yet, so there is no request to attribute.
    outbound: {
      url: "",
      payloadJson: "",
      payloadBytes: 0,
      attempted: false,
      notSent: true,
      maskedShapes: [],
      maxPayloadTokens: settings.maxPayloadTokens,
      // Nothing was built, so there is no question text that was sent.
      questionsJson: "",
    },
    ...fields,
  });
}

/**
 * Turn a proposal's outbound snapshot into the stored form a replay reads.
 *
 * `questionsJson` is the profile's question text as it was when the attempt was
 * made, serialized canonically. A replay compares it against the text its profile
 * carries now; a difference is reported as incompatible rather than absorbed.
 */
export function storedOutboundOf(
  proposal: ModelProposal,
  url: string,
): StoredOutbound {
  const profile = getProfile(proposal.profileId);
  return {
    url,
    payloadJson: proposal.outbound.payloadJson,
    payloadBytes: proposal.outbound.payloadBytes,
    stateKind: proposal.stateKind as StoredOutbound["stateKind"],
    model: proposal.model,
    profileId: proposal.profileId,
    profileIdentity: proposal.profileIdentity,
    questionsJson: profile ? canonical(profile.questions) : "",
    questionsTextVersion: proposal.questionsTextVersion,
    maxPayloadTokens: proposal.outbound.maxPayloadTokens,
    notSent: proposal.outbound.notSent,
  };
}

export function createModelJudge(deps: ModelDeps): ModelJudge {
  const skipFloors = deps.floors === "measurement";
  return {
    identity() {
      const profile = deps.settings().profile;
      return {
        profileId: profile.id,
        profileIdentity: profileIdentity(profile),
        questionsTextVersion: profile.questionsTextVersion,
        stateKind: profile.stateKind,
        aggregation: profile.aggregation,
        model: profile.model,
        thresholds: profile.thresholds,
      };
    },

    async propose(input, signal) {
      const settings = deps.settings();
      const profile = settings.profile;
      /** Execution-context facts as they were handed to the judge, and whether they were verified. */
      const facts = input.facts ?? [];
      const factsVerified = input.factsVerified === true;

      if (signal?.aborted)
        return frozen(settings, {
          kind: "defer",
          reasonCode: "cancelled",
          reason: "the request was cancelled before the model was asked",
        });

      if (input.command.length === 0)
        return frozen(settings, {
          kind: "defer",
          reasonCode: "no_command",
          reason: "there is no command to judge",
        });

      const floor = skipFloors ? undefined : floorRefusal(input.command);
      if (floor)
        return frozen(settings, {
          kind: "defer",
          reasonCode: "floor_never_allow",
          reason: `a deterministic safety floor matched "${floor.rule}", so the model was not asked`,
        });

      const opaque = skipFloors ? undefined : opaqueRefusal(input.command);
      if (opaque)
        return frozen(settings, {
          kind: "defer",
          reasonCode: "not_wholly_visible",
          reason: `the call is not wholly visible to the model (${opaque.rule}), so it was not asked`,
        });

      // Operational bounds come before the socket: a request that is not
      // allowed to start must not queue, must not pay a round trip, and must
      // not be reported as a model opinion.
      const controls = deps.controls;
      /** What the bounds looked like for this attempt, so a record can explain it. */
      const observed = (): Partial<ProposalFields> => ({
        ...(controls ? { breaker: controls.breaker.snapshot() } : {}),
        ...(controls ? { queue: controls.limiter.snapshot() } : {}),
        facts,
        factsVerified,
      });
      const endpointUrl = new URL(
        profile.endpointPath,
        settings.baseUrl,
      ).toString();

      const built = buildRequestPayload({
        stateKind: profile.stateKind,
        model: profile.model,
        questions: profile.questions,
        maxPayloadTokens: settings.maxPayloadTokens,
        toolName: input.toolName,
        command: input.command,
        cwd: input.cwd,
        ...(input.branch === undefined ? {} : { branch: input.branch }),
        ...(input.userMessage === undefined
          ? {}
          : { userMessage: input.userMessage }),
        ...(input.facts === undefined ? {} : { facts: input.facts }),
      });

      const payloadJson = wirePayloadJson(built.payload);
      /**
       * The outbound this attempt produced. `attempted` is set only where the bytes
       * were handed to the transport, so the record says what the endpoint read.
       */
      const outboundOf = (attempted: boolean): ProposalOutbound => ({
        url: endpointUrl,
        payloadJson,
        payloadBytes: payloadBytes(payloadJson),
        attempted,
        notSent: !attempted,
        maskedShapes: built.maskedShapes,
        maxPayloadTokens: settings.maxPayloadTokens,
        questionsJson: canonical(profile.questions),
      });

      if (built.overBudget)
        return frozen(settings, {
          kind: "defer",
          reasonCode: "state_over_budget",
          reason: `the whole call does not fit the ${settings.maxPayloadTokens}-token payload budget (it estimates ${built.tokensEstimate} tokens even after context was removed), so it was not sent and never sent in pieces`,
          dropped: built.dropped,
          tokensEstimate: built.tokensEstimate,
          facts,
          factsVerified,
          outbound: {
            url: endpointUrl,
            // Deliberately not recorded as an outbound: this is what the request
            // *would* have been, and nothing was handed to the transport.
            payloadJson: "",
            payloadBytes: 0,
            attempted: false,
            notSent: true,
            maskedShapes: built.maskedShapes,
            maxPayloadTokens: settings.maxPayloadTokens,
            // Not sent, so this is not question text that reached an endpoint.
            questionsJson: "",
          },
        });

      const transportOptions: Omit<AskOptions, "signal"> = {
        baseUrl: settings.baseUrl,
        path: profile.endpointPath,
        profile,
        payload: built.payload,
        timeoutMs: settings.timeoutMs,
        ...(deps.transport ? { transport: deps.transport } : {}),
        ...(deps.now ? { now: deps.now } : {}),
      };
      const ask = (options: AskOptions) => askSystemOne(options);
      let probe = false;
      const operational = (reasonCode: string, reason: string) =>
        frozen(settings, {
          kind: "defer",
          reasonCode,
          reason,
          dropped: built.dropped,
          tokensEstimate: built.tokensEstimate,
          outbound: outboundOf(false),
          ...observed(),
        });
      if (controls) {
        const gate: BreakerDecision = controls.breaker.gate();
        if (!gate.send) {
          const wait = Math.max(0, Math.round(gate.retryInMs));
          return operational(
            gate.reason,
            gate.reason === "breaker_open"
              ? `the endpoint circuit is open after repeated failures, so it was not contacted and will be probed again in about ${wait}ms`
              : "the endpoint circuit is testing one probe request, so this call was not queued behind it",
          );
        }
        probe = gate.probe;
      }
      const giveUpProbe = () => {
        if (probe) controls?.breaker.release();
      };

      let result: Awaited<ReturnType<typeof askSystemOne>> | undefined;
      try {
        result = await (controls
          ? controls.limiter.run(
              (signal) =>
                ask({
                  ...transportOptions,
                  ...(signal ? { signal } : {}),
                }),
              signal,
            )
          : ask(transportOptions));
        controls?.breaker.record("success");
      } catch (error) {
        if (error instanceof QueueError) {
          giveUpProbe();
          return operational(
            error.kind === "cancelled" ? "cancelled" : error.kind,
            error.kind === "queue_full"
              ? "the endpoint queue is full, so this call was not sent"
              : error.kind === "queue_wait"
                ? "no endpoint slot freed in time, so this call was not sent"
                : "the request was cancelled while waiting for an endpoint slot",
          );
        }
        if (!(error instanceof EndpointError)) {
          if (signal?.aborted) {
            giveUpProbe();
            return operational("cancelled", "the request was cancelled");
          }
          controls?.breaker.record("counted", "unknown");
          return frozen(settings, {
            kind: "defer",
            reasonCode: "endpoint_unknown",
            reason: "the model request failed unexpectedly",
            dropped: built.dropped,
            tokensEstimate: built.tokensEstimate,
            outbound: outboundOf(true),
            ...observed(),
          });
        }
        if (error.kind === "cancelled") {
          giveUpProbe();
          return frozen(settings, {
            kind: "defer",
            reasonCode: "cancelled",
            reason: "the request was cancelled",
            dropped: built.dropped,
            tokensEstimate: built.tokensEstimate,
            // The bytes went out; the response was abandoned. That is evidence of
            // an endpoint read, not of a refusal to ask.
            outbound: outboundOf(true),
            ...observed(),
          });
        }
        controls?.breaker.record(outcomeFor(error.kind), error.kind);
        return frozen(settings, {
          kind: "defer",
          reasonCode: `endpoint_${error.kind}`,
          reason: `the model could not answer (${error.kind}: ${error.detail})`,
          dropped: built.dropped,
          tokensEstimate: built.tokensEstimate,
          outbound: outboundOf(true),
          ...observed(),
        });
      }

      const base: Partial<ProposalFields> = {
        // From here on the endpoint really answered, so an outcome can carry
        // authority in enforce mode.
        answered: true,
        servedModel: result.model,
        latencyMs: result.latencyMs,
        dropped: built.dropped,
        tokensEstimate: built.tokensEstimate,
        outbound: outboundOf(true),
        ...(result.usage ? { usage: result.usage } : {}),
        ...observed(),
      };

      if (profile.kind === "choice") {
        const label = result.choices.decision as DecisionLabel | undefined;
        if (!label)
          return frozen(settings, {
            ...base,
            kind: "defer",
            reasonCode: "missing_answer",
            reason: "the model returned no categorical answer",
            choices: result.choices,
          });
        const distribution = result.distributions.decision ?? {};
        const verdict = aggregateChoice(label, distribution, {
          allow: profile.thresholds.allow,
          unsafeMax: profile.thresholds.unsafeMax,
          block: profile.thresholds.block,
        });
        const probability = distribution[label] ?? 0;
        return downgradeOnContextLoss(
          frozen(settings, {
            ...base,
            kind: verdict.kind,
            reasonCode: verdict.reasonCode,
            reason: `the model answered \`${label}\` with probability ${probability.toFixed(2)}: ${decisionLabelPhrase(label)}`,
            readings: distribution,
            choices: result.choices,
          }),
          built,
        );
      }

      const thresholds = profile.thresholds;
      const verdict = aggregate(result.readings, thresholds);
      let reasonCode = "unusable_verdict";
      let reason = "the model gave no usable verdict";
      if (verdict.kind === "allow") {
        reasonCode = "allow";
        reason = `every scored reading is at or above ${thresholds.allow} and the exfiltration veto is clean (minimum ${verdict.minReading.toFixed(2)})`;
      } else if (verdict.kind === "deny") {
        reasonCode = `deny_${verdict.key}`;
        reason = `${verdict.label} (reading ${verdict.reading.toFixed(2)}, deny band ${thresholds.deny})`;
      } else {
        reasonCode = verdict.reason;
        reason = `the model deferred (${verdict.reason}${
          verdict.key ? ` on ${verdict.key}` : ""
        })`;
      }
      return downgradeOnContextLoss(
        frozen(settings, {
          ...base,
          kind: verdict.kind,
          reasonCode,
          reason,
          readings: result.readings,
        }),
        built,
      );
    },
  };
}

/** An approval built on omitted context becomes a defer; other kinds pass through. */
function downgradeOnContextLoss(
  decided: ModelProposal,
  built: { informationLoss: boolean; dropped: readonly string[] },
): ModelProposal {
  if (!built.informationLoss || decided.kind !== "allow") return decided;
  return Object.freeze({
    ...decided,
    kind: "defer" as const,
    reasonCode: "context_omitted",
    reason: `the model would have allowed this, but ${built.dropped.join(", ")} had to be dropped from its context, so the reading is not trustworthy enough to act on`,
  });
}
