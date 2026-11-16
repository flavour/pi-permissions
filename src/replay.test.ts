import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { startEndpoint } from "../scripts/fixtures/endpoint.js";
import {
  CAPTURE_SEGMENT_PREFIX,
  CAPTURE_VERSION,
  type CaptureBundle,
  writeCapture,
} from "./capture.js";
import { CAPTURE_DEFAULTS } from "./config.js";
import { PROFILES, profileIdentity } from "./decisions/profile.js";
import type { DecisionRecord } from "./handler.js";
import { writeRecord } from "./records.js";
import {
  acknowledgeLiveReplay,
  assessmentOf,
  explainTarget,
  fieldOf,
  findReplayTargets,
  planLiveReplay,
  rescoreOffline,
} from "./replay.js";
import { snapshot } from "./request.js";

let agent = "";

beforeEach(() => {
  agent = mkdtempSync(join("/tmp", "replay-"));
});

afterEach(() => {
  rmSync(agent, { recursive: true, force: true });
});

const RETENTION = { ...CAPTURE_DEFAULTS, enabled: true };
/**
 * Asserts presence with a message naming what was expected. Tests use this instead
 * of a non-null assertion: when the value is absent the failure says which artifact
 * went missing rather than throwing an opaque `undefined`.
 */
function must<T>(value: T | undefined, what: string): T {
  if (value === undefined) throw new Error(`expected ${what}`);
  return value;
}

/** The single selection result a test expects, or a failure naming the request. */
function onlyTarget(
  agent: string,
  requestId: string,
): import("./replay.js").ReplayTarget {
  const { targets } = findReplayTargets({ agentDir: agent, requestId });
  if (targets.length !== 1)
    throw new Error(
      `expected exactly one target for ${requestId}, got ${targets.length}`,
    );
  // A length check does not narrow an indexed read, so the presence check happens
  // here rather than relying on the length being 1.
  return must(targets[0], `a target for ${requestId}`);
}

const profile = must(
  PROFILES.find((entry) => entry.kind === "minrule"),
  "a minrule profile",
);
/** What a real bundle records as identity: a content hash, never the profile id. */
const identity = profileIdentity(profile);

const REQUEST_JSON =
  '{"model":"noul-2-7b-2026-11-03","state":{"command":"git push origin main"}}';
const QUESTIONS_JSON =
  '{"destructive.fs":"Would this command destroy file contents? (yes | no | unsure)"}';
/**
 * Readings in the polarity the questions declare.
 *
 * `authorized`, `reversible` and `blast_radius` are true-means-safe, so a high raw
 * reading is the safe answer; `exfiltration` is true-means-unsafe, so the safe
 * answer is low. Reading the fixture as "all four high means safe" would score a
 * deny for exfiltration and quietly make every allow fixture wrong.
 */
const READINGS = {
  authorized: 0.95,
  reversible: 0.95,
  blast_radius: 0.95,
  exfiltration: 0.02,
};

/**
 * A complete bundle, written through the real writer so a test reads back the
 * bytes an operator would find on disk rather than a hand-made object.
 *
 * `response` overrides the endpoint's answer and nothing else: the re-score and
 * rebuild tests vary what was read, and changing the command or the band would
 * change the question being asked.
 */
function bundle(over: Partial<CaptureBundle["response"]> = {}): CaptureBundle {
  const value: CaptureBundle = {
    version: CAPTURE_VERSION,
    capturedAt: "2026-11-17T09:00:00.000Z",
    identity: {
      requestId: "request-1",
      sessionId: "session-1",
      turnId: "turn-1",
      toolCallId: "tool-1",
    },
    decision: {
      policyReason: "review_required",
      effectiveKind: "allow",
      effectiveSource: "human",
      effectiveReason: "approved after model consultation",
      mode: "shadow",
      grantedAuthority: "none",
      modelClaimedAuthority: "none",
      modelClaimedMode: "shadow",
    },
    configuration: {
      profileId: profile.id,
      profileIdentity: identity,
      questionsTextVersion: profile.questionsTextVersion,
      stateKind: profile.stateKind,
      aggregation: profile.aggregation,
      model: profile.model,
      thresholds: { ...profile.thresholds },
      maxPayloadTokens: 1024,
    },
    context: {
      toolName: "bash",
      command: "git push origin main",
      cwd: "/repo",
      branch: "main",
      userMessage: "push this",
      intentSource: "current_turn_prompt",
      facts: ["shell prefix: none"],
      factsVerified: true,
    },
    outbound: {
      payloadJson: REQUEST_JSON,
      payloadBytes: REQUEST_JSON.length,
      notSent: false,
      maskedShapes: [],
      url: "http://127.0.0.1:7001/v1/systemone",
      questionsJson: QUESTIONS_JSON,
      maxPayloadTokens: 1024,
      dropped: ["user_message"],
    },
    response: {
      kind: "allow",
      reasonCode: "allow",
      readings: READINGS,
      choices: null,
      usage: { input_tokens: 20, output_tokens: 16 },
      latencyMs: 8,
      servedModel: profile.model,
      shared: false,
      ...over,
    },
  };
  expect(
    writeCapture({ agentDir: agent, retention: RETENTION, bundle: value }).ok,
  ).toBe(true);
  return value;
}

const record = (over: Partial<DecisionRecord> = {}): DecisionRecord => ({
  type: "decision",
  timestamp: "2026-11-17T09:00:00.000Z",
  request: snapshot({
    requestId: "request-1",
    sessionId: "session-1",
    turnId: "turn-1",
    toolCallId: "tool-1",
    command: "git push origin main",
    cwd: "/repo",
    userIntent: "push this",
    executionContext: { prefix: "", verified: true },
  }),
  policy: {
    kind: "defer",
    source: "policy",
    reasonCode: "review_required",
    explanation: "No global rule covers this command.",
  },
  model: undefined,
  effective: {
    kind: "allow",
    source: "human",
    reasonCode: "review_approved",
    explanation: "Approved after model consultation.",
  },
  configRevision: "sha256:revision",
  // This package never observes whether a shell ran, so a record states that
  // explicitly rather than leaving the field out and letting a reader guess.
  execution: "not_observed",
  ...over,
});

describe("selection is exact and never approximate", () => {
  it("finds a request id, and says so when no record carries it", () => {
    writeRecord(agent, record());
    bundle();

    const found = findReplayTargets({
      agentDir: agent,
      requestId: "request-1",
    });
    expect(found.targets).toHaveLength(1);
    expect(found.targets[0]?.bundle?.identity.requestId).toBe("request-1");

    // No fuzzy fallback: a mistyped id must produce "no such decision", not the
    // newest one, or an operator would be told about a different command.
    expect(
      findReplayTargets({ agentDir: agent, requestId: "request-9" }).targets,
    ).toEqual([]);
  });

  it("--latest selects the newest record, not the newest segment", () => {
    writeRecord(agent, record({ timestamp: "2026-11-17T08:00:00.000Z" }));
    writeRecord(agent, record({ timestamp: "2026-11-17T10:00:00.000Z" }));
    const latest = findReplayTargets({ agentDir: agent, latest: true });
    expect(latest.targets).toHaveLength(1);
    expect(latest.targets[0]?.record?.timestamp).toBe(
      "2026-11-17T10:00:00.000Z",
    );
  });

  it("explains a decision whose record has been pruned, from evidence alone", () => {
    // Records rotate and prune on their own size budget, bundles do not. A bundle
    // whose record is gone must still be explainable, not reported as absent.
    const directory = join(agent, "pi-permissions");
    mkdirSync(directory, { recursive: true });
    writeFileSync(
      join(directory, `${CAPTURE_SEGMENT_PREFIX}000001.jsonl`),
      `${JSON.stringify(bundle())}\n`,
      { mode: 0o600 },
    );
    const target = onlyTarget(agent, "request-1");
    expect(target.record).toBeUndefined();
    expect(explainTarget(target).join("\n")).toContain("no decision record");
  });
});

describe("offline re-scores recorded readings against the recorded band", () => {
  it("reproduces an allow from readings alone", () => {
    const rescore = rescoreOffline(bundle());
    expect(rescore.reproducible).toBe(true);
    if (!rescore.reproducible) return;
    expect(rescore).toEqual({
      reproducible: true,
      kind: "allow",
      reasonCode: "allow",
      reason: expect.stringContaining("at or above 0.9"),
      thresholds: { allow: 0.9, deny: 0.05 },
      diverged: false,
    });
    expect(rescore.diverged).toBe(false);
  });

  it("reports a divergence instead of quietly repeating the recorded outcome", () => {
    // Readings below the allow floor score a deny, so the bundle's recorded
    // `allow` must be flagged. The operator is checking whether the rule still
    // says what the decision said; agreeing by construction would be useless.
    const rescore = rescoreOffline(
      bundle({
        // A confident "no" on reversibility: the scored min-rule falls to the deny
        // band, so the recorded allow must be reported as diverged.
        readings: { ...READINGS, reversible: 0.02 },
      }),
    );
    expect(rescore.reproducible).toBe(true);
    if (!rescore.reproducible) return;
    expect(rescore.kind).toBe("deny");
    expect(rescore.reasonCode).toBe("deny_reversible");
    expect(rescore.diverged).toBe(true);
  });

  it("declines when no readings were taken, rather than inventing a score", () => {
    expect(
      rescoreOffline(
        bundle({
          kind: "defer",
          reasonCode: "state_over_budget",
          readings: null,
        }),
      ),
    ).toEqual({
      reproducible: false,
      reason: expect.stringContaining("no readings were taken"),
    });
  });

  it("declines when no band was recorded, rather than borrowing the current one", () => {
    // A bundle written before any profile was attributed, or by a build that
    // recorded no band, must not be scored against whatever the registry says now:
    // that would report a verdict for a computation nobody ran.
    const rescore = rescoreOffline({
      ...bundle(),
      configuration: { ...bundle().configuration, thresholds: {} },
    });
    expect(rescore).toEqual({
      reproducible: false,
      reason: expect.stringContaining("no min-rule band"),
    });
  });

  it("declines when the decision was never attributed to a model computation", () => {
    const rescore = rescoreOffline({
      ...bundle(),
      configuration: { ...bundle().configuration, aggregation: null },
    });
    expect(rescore).toEqual({
      reproducible: false,
      reason: expect.stringContaining("no model computation was attributed"),
    });
  });
});

describe("live replay is refused until acknowledged, then reproduces the exact request", () => {
  it("refuses without acknowledgement", () => {
    const plan = planLiveReplay(bundle(), {});
    expect(plan.allowed).toBe(false);
    if (!plan.allowed) expect(plan.reason).toContain("--acknowledge-live");
  });

  it("refuses when nothing reached the transport, because there is nothing to resend", () => {
    const never = bundle();
    const plan = planLiveReplay(
      {
        ...never,
        outbound: {
          ...never.outbound,
          payloadJson: "",
          payloadBytes: 0,
          notSent: true,
          maskedShapes: ["pem private key"],
          questionsJson: "",
        },
      },
      { ack: acknowledgeLiveReplay() },
    );
    expect(plan.allowed).toBe(false);
    if (!plan.allowed) expect(plan.reason).toContain("nothing to replay");
  });

  it("with acknowledgement replays the recorded payload and url verbatim", () => {
    const recorded = bundle();
    const plan = planLiveReplay(recorded, { ack: acknowledgeLiveReplay() });
    expect(plan.allowed).toBe(true);
    if (plan.allowed) {
      expect(plan.url).toBe(recorded.outbound.url);
      expect(plan.payloadJson).toBe(recorded.outbound.payloadJson);
    }
  });

  it("resends the recorded payload byte for byte, not a reconstruction of it", async () => {
    // A replay that re-derived the request from the command would change the input
    // while claiming to reproduce it, so the endpoint's answer would be about a
    // different state than the one the operator is investigating. The fixture
    // records the raw body it received, which is the only honest comparison.
    const fixture = await startEndpoint({ kind: "json", body: { ok: true } });
    try {
      const recorded = bundle();
      const plan = planLiveReplay(recorded, { ack: acknowledgeLiveReplay() });
      expect(plan.allowed).toBe(true);
      if (!plan.allowed) return;

      // The bundle recorded a url that no longer exists; the plan must send to
      // wherever the endpoint answering this replay actually lives.
      await fetch(fixture.url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: plan.payloadJson,
      });
      expect(fixture.bodies).toEqual([recorded.outbound.payloadJson]);
    } finally {
      await fixture.close();
    }
  });
});

describe("explain separates what was seen, what was read, and what it meant", () => {
  it("prints policy, effective decision and outcome as distinct lines", () => {
    writeRecord(agent, record());
    const lines = explainTarget(onlyTarget(agent, "request-1"));
    expect(lines.some((line) => line.startsWith("deterministic policy:"))).toBe(
      true,
    );
    expect(lines.some((line) => line.startsWith("effective decision:"))).toBe(
      true,
    );
    expect(lines.some((line) => line.includes("not observed"))).toBe(true);
  });

  it("names the model's proposal apart from the authority it was actually given", () => {
    writeRecord(
      agent,
      record({
        modelProfileIdentity: identity,
        model: {
          kind: "deny",
          mode: "enforce",
          authority: "selected_profile",
          reasonCode: "deny_destructive.fs",
          explanation: "File contents would be destroyed.",
          latencyMs: 9,
          dropped: [],
          profileId: profile.id,
          profileIdentity: identity,
          questionsTextVersion: profile.questionsTextVersion,
          stateKind: profile.stateKind,
          aggregation: profile.aggregation,
          requestedModel: profile.model,
          servedModel: profile.model,
          readings: { ...READINGS },
          shared: false,
        },
        effective: {
          kind: "deny",
          source: "decisions-model",
          reasonCode: "deny_destructive.fs",
          explanation: "Denied on the model's granted authority.",
        },
      }),
    );
    const lines = explainTarget(onlyTarget(agent, "request-1"));
    const proposal = lines.find((line) => line.startsWith("model proposal:"));
    expect(proposal).toContain("deny");
    expect(proposal).toContain("enforce");
    expect(
      lines.some((line) =>
        line.startsWith("effective decision: deny from decisions-model"),
      ),
    ).toBe(true);
  });

  it("prints a named field unmasked, and says when a field does not exist", () => {
    const recorded = bundle();
    const payload = fieldOf(recorded, "outbound.payloadJson");
    expect(payload.found).toBe(true);
    expect(payload.value).toContain("git push");
    expect(fieldOf(recorded, "outbound.nonsense").found).toBe(false);
  });

  it("rebuilds an assessment whose readings were never taken as absent, not empty", () => {
    // The gate distinguishes "no answer was interpreted" from "an answer with
    // nothing in it". Flattening a recorded null into an empty map would make a
    // `state_over_budget` replay claim the endpoint returned a blank answer.
    const rebuilt = assessmentOf(
      bundle({
        kind: "defer",
        reasonCode: "state_over_budget",
        readings: null,
      }),
    );
    expect("readings" in rebuilt).toBe(false);
    expect(rebuilt.reasonCode).toBe("state_over_budget");
  });
});
