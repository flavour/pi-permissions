/**
 * Evidence-capture tests: the privacy contract and the append-only boundaries.
 *
 * Two things matter here beyond normal I/O. A bundle must record what was
 * *actually* handed to the transport rather than a reconstruction, and a refusal
 * to write must never damage what is already recorded — no truncation, no pruning,
 * no half-written line. Tests assert the failures as carefully as the successes,
 * because an operator's question is usually "why is this evidence missing".
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  bundleFromCall,
  CAPTURE_SEGMENT_PREFIX,
  CAPTURE_VERSION,
  type CaptureBundle,
  captureDirectory,
  captureSegments,
  readCaptures,
  writeCapture,
} from "./capture.js";
import { CAPTURE_DEFAULTS, type ModelCaptureConfig } from "./config.js";
import { canonical, getProfile, profileIdentity } from "./decisions/profile.js";
import type { ModelAssessment } from "./request.js";

let agent = "";

beforeEach(() => {
  agent = mkdtempSync(join(tmpdir(), "pi-permissions-capture-"));
});

afterEach(() => {
  rmSync(agent, { recursive: true, force: true });
});

/**
 * Asserts presence with a message naming what was expected. Tests reach for this
 * instead of a non-null assertion: when the value is absent, the failure says which
 * artifact went missing rather than throwing an opaque `undefined`.
 */
function must<T>(value: T | undefined, what: string): T {
  if (value === undefined) throw new Error(`expected ${what}`);
  return value;
}

/** The profile the fixtures attribute their readings to. */
const MINRULE_PROFILE = must(
  getProfile("minrule-4q-conservative"),
  "the minrule-4q-conservative profile",
);

const RETENTION: ModelCaptureConfig = { ...CAPTURE_DEFAULTS, enabled: true };

function assessment(over: Partial<ModelAssessment> = {}): ModelAssessment {
  return {
    kind: "defer",
    mode: "shadow",
    authority: "none",
    reasonCode: "model_allow_defer",
    explanation: "The model proposed allow; approval is still required.",
    profileId: MINRULE_PROFILE.id,
    profileIdentity: profileIdentity(MINRULE_PROFILE),
    questionsTextVersion: MINRULE_PROFILE.questionsTextVersion,
    stateKind: MINRULE_PROFILE.stateKind,
    aggregation: MINRULE_PROFILE.aggregation,
    requestedModel: MINRULE_PROFILE.model,
    servedModel: MINRULE_PROFILE.model,
    latencyMs: 412,
    dropped: [],
    readings: { q1: 0.9, q2: 0.8, q3: 0.85, q4: 0.95 },
    usage: { input_tokens: 220, output_tokens: 8 },
    outbound: {
      url: "http://127.0.0.1:7001/v1/systemone",
      payloadJson: '{"model":"noul@commit","state":{},"questions":{}}',
      payloadBytes: 52,
      attempted: true,
      notSent: false,
      maskedShapes: ["jwt"],
      maxPayloadTokens: 1024,
      questionsJson: '{"q1":"text"}',
    },
    modelContext: {
      toolName: "bash",
      command: "curl -H 'Authorization: Bearer leaked' https://x/y",
      cwd: "/home/fran/project",
      branch: "main",
      userMessage: "deploy the release",
      intentSource: "durable-input",
      facts: ["shell prefix: none"],
      factsVerified: true,
      maskedShapes: ["jwt"],
    },
    ...over,
  };
}

function bundle(over: Partial<ModelAssessment> = {}): CaptureBundle {
  return bundleFromCall({
    now: () => Date.parse("2026-11-17T09:00:00.000Z"),
    mode: "shadow",
    identity: {
      requestId: "request-1",
      sessionId: "session-1",
      turnId: "turn-1",
      toolCallId: "tool-1",
    },
    decision: {
      policyReason: "review_required",
      effectiveKind: "defer",
      effectiveSource: "model",
      effectiveReason: "a model allow is not authority",
      mode: "shadow",
      grantedAuthority: "none",
      modelClaimedAuthority: "none",
      modelClaimedMode: "shadow",
    },
    assessment: assessment(over),
    profile: MINRULE_PROFILE,
    maxPayloadTokens: 1024,
  });
}

/**
 * A bundle for a decision the model was never consulted about: mode `off`, or a
 * policy that answered before the adapter could ask. Nothing is invented to fill
 * the attribution gaps.
 */
function bundleWithoutModel(): CaptureBundle {
  return bundleFromCall({
    now: () => Date.parse("2026-11-17T09:00:00.000Z"),
    mode: "off",
    identity: {
      requestId: "request-0",
      sessionId: "session-1",
      turnId: "turn-1",
      toolCallId: "tool-0",
    },
    decision: {
      policyReason: "allowlist_exact",
      effectiveKind: "allowed",
      effectiveSource: "none",
      effectiveReason: "An exact allowlist rule decided this.",
      mode: "off",
      grantedAuthority: "none",
      modelClaimedAuthority: "none",
      modelClaimedMode: "off",
    },
    assessment: {
      kind: "defer",
      mode: "off",
      authority: "none",
      reasonCode: "model_off",
      explanation: "Model mode is off.",
      latencyMs: 0,
      dropped: [],
    },
    profile: undefined,
    maxPayloadTokens: 1024,
  });
}

/**
 * A bundle for a state that was over the payload ceiling: the request was built,
 * masked and measured, then refused before the transport. There are no readings
 * and no usage, because nothing was asked — omitting those fields is the point, so
 * `bundleFromCall` records `null` rather than an empty answer.
 */
function bundleOverBudget(): CaptureBundle {
  const base = assessment();
  const { readings: _readings, usage: _usage, ...withoutReadings } = base;
  return bundleFromCall({
    now: () => Date.parse("2026-11-17T09:00:00.000Z"),
    mode: "shadow",
    identity: {
      requestId: "request-2",
      sessionId: "session-1",
      turnId: "turn-1",
      toolCallId: "tool-2",
    },
    decision: {
      policyReason: "review_required",
      effectiveKind: "defer",
      effectiveSource: "none",
      effectiveReason: "State exceeded the payload ceiling.",
      mode: "shadow",
      grantedAuthority: "none",
      modelClaimedAuthority: "none",
      modelClaimedMode: "shadow",
    },
    assessment: {
      ...withoutReadings,
      kind: "defer",
      reasonCode: "state_over_budget",
      explanation:
        "The request state exceeded the payload ceiling, so no question was asked.",
      latencyMs: 0,
      dropped: ["user_message"],
      outbound: {
        url: "http://127.0.0.1:7001/v1/systemone",
        payloadJson: "",
        payloadBytes: 0,
        attempted: false,
        notSent: true,
        maskedShapes: ["pem private key"],
        maxPayloadTokens: 1024,
        questionsJson: "",
      },
    },
    profile: MINRULE_PROFILE,
    maxPayloadTokens: 1024,
  });
}

const written = () =>
  captureSegments(agent).flatMap((path) =>
    readFileSync(path, "utf8")
      .split("\n")
      .filter((line) => line.length > 0),
  );

describe("capture is opt-in and never implied", () => {
  it("collects nothing when the setting is off", () => {
    const result = writeCapture({
      agentDir: agent,
      retention: { ...RETENTION, enabled: false },
      bundle: bundle(),
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.issue.failure).toBe("capture_disabled");
    expect(existsSync(captureDirectory(agent))).toBe(false);
  });

  it("is off in the defaults, so enabling the model does not enable it", () => {
    expect(CAPTURE_DEFAULTS.enabled).toBe(false);
  });

  it("records the payload that was sent, byte-for-byte", () => {
    const result = writeCapture({
      agentDir: agent,
      retention: RETENTION,
      bundle: bundle(),
    });
    expect(result.ok).toBe(true);
    const [recorded] = written();
    expect(recorded).toBeDefined();
    const parsed = JSON.parse(
      must(recorded, "the recorded bundle"),
    ) as CaptureBundle;
    expect(parsed.version).toBe(CAPTURE_VERSION);
    expect(parsed.outbound.payloadJson).toBe(
      '{"model":"noul@commit","state":{},"questions":{}}',
    );
    expect(parsed.outbound.payloadBytes).toBe(52);
    expect(parsed.outbound.notSent).toBe(false);
    expect(parsed.outbound.maskedShapes).toEqual(["jwt"]);
    expect(parsed.response.usage).toEqual({
      input_tokens: 220,
      output_tokens: 8,
    });
  });

  it("writes raw intent only in the private bundle, and says where it came from", () => {
    const write = writeCapture({
      agentDir: agent,
      retention: RETENTION,
      bundle: bundle(),
    });
    expect(write.ok).toBe(true);
    const parsed = JSON.parse(must(written()[0], "a written segment"));
    expect(parsed.context.userMessage).toBe("deploy the release");
    expect(parsed.context.intentSource).toBe("durable-input");
    expect(parsed.context.factsVerified).toBe(true);
  });

  it("creates the capture directory privately", () => {
    writeCapture({ agentDir: agent, retention: RETENTION, bundle: bundle() });
    const directory = captureDirectory(agent);
    expect(lstatSync(directory).isSymbolicLink()).toBe(false);
    expect(lstatSync(directory).mode & 0o777).toBe(0o700);
    const [path] = captureSegments(agent);
    expect(lstatSync(must(path, "the segment path")).mode & 0o777).toBe(0o600);
  });

  it("tightens a segment that already exists with loose permissions", () => {
    // `mode` on an append only applies at creation, so a segment created by an
    // earlier version, or widened by a umask-less tool, would keep 0644 and leak
    // unredacted commands and user intent to anyone who can read the file. The
    // mode is asserted on the descriptor at write time, every time.
    const directory = captureDirectory(agent);
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const path = join(directory, `${CAPTURE_SEGMENT_PREFIX}000001.jsonl`);
    writeFileSync(path, "");
    chmodSync(path, 0o644);
    expect(lstatSync(path).mode & 0o777).toBe(0o644);

    const result = writeCapture({
      agentDir: agent,
      retention: RETENTION,
      bundle: bundle(),
    });
    expect(result.ok).toBe(true);
    expect(lstatSync(path).mode & 0o777).toBe(0o600);
  });

  it("refuses to append through a symlink planted at the segment path", () => {
    // A symlink is easy to plant in a directory an attacker can write to, and an
    // append that follows it puts raw evidence somewhere the private-directory
    // protection never covered. The directory check alone is not enough: the
    // segment itself has to be opened without following links.
    const outside = mkdtempSync(join(tmpdir(), "capture-outside-"));
    const directory = captureDirectory(agent);
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const target = join(outside, "victim.jsonl");
    writeFileSync(target, "pre-existing\n");
    symlinkSync(
      target,
      join(directory, `${CAPTURE_SEGMENT_PREFIX}000001.jsonl`),
      "file",
    );

    const result = writeCapture({
      agentDir: agent,
      retention: RETENTION,
      bundle: bundle(),
    });
    expect(result.ok).toBe(false);
    expect(readFileSync(target, "utf8")).toBe("pre-existing\n");
    rmSync(outside, { recursive: true, force: true });
  });
});

describe("refusals to ask are recorded as refusals", () => {
  it("captures a call that never reached the transport with an empty payload", () => {
    const parsed = JSON.parse(
      (() => {
        const result = writeCapture({
          agentDir: agent,
          retention: RETENTION,
          bundle: bundleOverBudget(),
        });
        expect(result.ok).toBe(true);
        return must(written()[0], "a written segment");
      })(),
    );
    expect(parsed.outbound.notSent).toBe(true);
    expect(parsed.outbound.payloadJson).toBe("");
    expect(parsed.outbound.payloadBytes).toBe(0);
    // The raw command and its secret shape are still recorded, unmasked, so the
    // refusal can be explained without pretending nothing was collected.
    expect(parsed.outbound.maskedShapes).toEqual(["pem private key"]);
    expect(parsed.response.reasonCode).toBe("state_over_budget");
    expect(parsed.response.readings).toBeNull();
  });

  it("keeps a shared reading attributable as shared", () => {
    const result = writeCapture({
      agentDir: agent,
      retention: RETENTION,
      bundle: bundle({ shared: true }),
    });
    expect(result.ok).toBe(true);
    expect(
      JSON.parse(must(written()[0], "a written segment")).response.shared,
    ).toBe(true);
  });

  it("records nothing to attribute when no model ran", () => {
    const result = writeCapture({
      agentDir: agent,
      retention: RETENTION,
      bundle: bundleWithoutModel(),
    });
    expect(result.ok).toBe(true);
    const parsed = JSON.parse(
      must(written()[0], "a written segment"),
    ) as CaptureBundle;
    expect(parsed.configuration.profileIdentity).toBeNull();
    expect(parsed.configuration.model).toBeNull();
    expect(parsed.outbound.notSent).toBe(true);
    expect(parsed.context.userMessage).toBeNull();
    expect(parsed.context.intentSource).toBeNull();
  });
});

describe("limits bind against the exact bytes", () => {
  it("refuses a bundle over the per-bundle ceiling without writing it", () => {
    const result = writeCapture({
      agentDir: agent,
      retention: { ...RETENTION, maxBundleBytes: 400 },
      bundle: bundle(),
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.issue.failure).toBe("bundle_over_limit");
    expect(captureSegments(agent)).toHaveLength(0);
  });

  it("starts a new segment when the current file is full and leaves it alone", () => {
    const retention = { ...RETENTION, maxFileBytes: 600 };
    expect(
      writeCapture({ agentDir: agent, retention, bundle: bundle() }).ok,
    ).toBe(true);
    const [first] = captureSegments(agent);
    const bytes = readFileSync(must(first, "the first segment")).length;
    expect(
      writeCapture({ agentDir: agent, retention, bundle: bundle() }).ok,
    ).toBe(true);
    const segments = captureSegments(agent);
    expect(segments).toHaveLength(2);
    expect(readFileSync(must(first, "the first segment")).length).toBe(bytes);
    expect(
      must(segments[1], "the second segment") ===
        must(first, "the first segment"),
    ).toBe(false);
    expect(segments.map((path) => path.split("/").at(-1))).toEqual([
      `${CAPTURE_SEGMENT_PREFIX}000001.jsonl`,
      `${CAPTURE_SEGMENT_PREFIX}000002.jsonl`,
    ]);
  });

  it("refuses to start a third file once maxFiles binds, without pruning", () => {
    const retention = { ...RETENTION, maxFileBytes: 600, maxFiles: 2 };
    for (let index = 0; index < 3; index += 1) {
      writeCapture({ agentDir: agent, retention, bundle: bundle() });
    }
    expect(captureSegments(agent)).toHaveLength(2);
    expect(readdirSync(captureDirectory(agent))).toHaveLength(2);
  });

  it("refuses when the directory ceiling binds and keeps every existing byte", () => {
    const retention = {
      ...RETENTION,
      maxFileBytes: 100000,
      maxTotalBytes: 1000,
    };
    const first = writeCapture({
      agentDir: agent,
      retention,
      bundle: bundle(),
    });
    expect(first.ok).toBe(true);
    const kept = readFileSync(
      must(captureSegments(agent)[0], "a kept segment"),
      "utf8",
    );
    const second = writeCapture({
      agentDir: agent,
      retention,
      bundle: bundle(),
    });
    expect(second.ok).toBe(false);
    if (!second.ok) expect(second.issue.failure).toBe("directory_over_limit");
    expect(
      readFileSync(must(captureSegments(agent)[0], "a kept segment"), "utf8"),
    ).toBe(kept);
  });

  it("never truncates or rewrites: a refused write leaves the file untouched", () => {
    const retention = { ...RETENTION, maxBundleBytes: 5000 };
    writeCapture({ agentDir: agent, retention, bundle: bundle() });
    const path = must(captureSegments(agent)[0], "a kept segment");
    const before = readFileSync(path);
    const refused = writeCapture({
      agentDir: agent,
      retention: { ...RETENTION, maxBundleBytes: 10 },
      bundle: bundle(),
    });
    expect(refused.ok).toBe(false);
    if (!refused.ok) expect(refused.issue.failure).toBe("bundle_over_limit");
    expect(readFileSync(path)).toEqual(before);
  });
});

describe("the private store keeps raw evidence private", () => {
  /**
   * A segment that exists before the gate writes to it is the realistic case: the
   * operator's umask, an explicit chmod, or a restored backup all produce one. It is
   * also the case that made the mode argument decorative.
   */
  it("tightens an existing segment instead of appending to a world-readable one", () => {
    const directory = captureDirectory(agent);
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const path = join(directory, `${CAPTURE_SEGMENT_PREFIX}000001.jsonl`);
    writeFileSync(path, "");
    chmodSync(path, 0o644);
    expect(lstatSync(path).mode & 0o777).toBe(0o644);

    const result = writeCapture({
      agentDir: agent,
      retention: RETENTION,
      bundle: bundle(),
    });
    expect(result.ok).toBe(true);
    // The mode is asserted on the descriptor at write time, so it does not depend on
    // who created the file or what the umask was when they did.
    expect(lstatSync(path).mode & 0o777).toBe(0o600);
    expect(readCaptures(agent).bundles).toHaveLength(1);
  });

  it("tightens a widened store directory rather than leaving it group-readable", () => {
    const directory = captureDirectory(agent);
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    chmodSync(directory, 0o755);
    const result = writeCapture({
      agentDir: agent,
      retention: RETENTION,
      bundle: bundle(),
    });
    expect(result.ok).toBe(true);
    expect(lstatSync(directory).mode & 0o777).toBe(0o700);
  });

  /**
   * The directory check the suite already has does not cover this: the symlink sits at
   * the file the store is about to *open*, so verifying the directory proves nothing
   * about the destination. `appendFileSync` follows it; `O_NOFOLLOW` does not.
   */
  it("refuses a segment path that is a symlink, and writes nothing through it", () => {
    const directory = captureDirectory(agent);
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const outside = join(agent, "outside.log");
    writeFileSync(outside, "INJECTED ");
    symlinkSync(
      outside,
      join(directory, `${CAPTURE_SEGMENT_PREFIX}000001.jsonl`),
    );

    const result = writeCapture({
      agentDir: agent,
      retention: RETENTION,
      bundle: bundle(),
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.issue.failure).toBe("symlink_refused");
    expect(readFileSync(outside, "utf8")).toBe("INJECTED ");
  });

  /**
   * A rotated segment is opened through the same call, so a symlink planted at the
   * path rotation is about to create gets the same answer — and the already-filled
   * segment has to survive untouched, because that is the evidence that exists.
   */
  it("refuses a rotated segment whose path is a symlink, keeping the filled segment intact", () => {
    const directory = captureDirectory(agent);
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const size = canonical(bundle()).length + 1;
    const retention = { ...RETENTION, maxFileBytes: size };
    expect(
      writeCapture({ agentDir: agent, retention, bundle: bundle() }).ok,
    ).toBe(true);

    const outside = join(agent, "outside.log");
    writeFileSync(outside, "INJECTED ");
    symlinkSync(
      outside,
      join(directory, `${CAPTURE_SEGMENT_PREFIX}000002.jsonl`),
    );

    const rotated = writeCapture({
      agentDir: agent,
      retention,
      bundle: bundle(),
    });
    expect(rotated.ok).toBe(false);
    if (!rotated.ok) expect(rotated.issue.failure).toBe("symlink_refused");
    expect(readFileSync(outside, "utf8")).toBe("INJECTED ");
    expect(readCaptures(agent).bundles).toHaveLength(1);
  });

  it("creates a fresh segment private, whatever the process umask was", () => {
    const result = writeCapture({
      agentDir: agent,
      retention: RETENTION,
      bundle: bundle(),
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(lstatSync(result.segment).mode & 0o777).toBe(0o600);
  });
});

describe("malformed and out-of-band evidence is reported, not skipped", () => {
  function seed(line: string): void {
    const directory = captureDirectory(agent);
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    appendFileSync(
      join(directory, `${CAPTURE_SEGMENT_PREFIX}000001.jsonl`),
      line,
      "utf8",
    );
  }

  it("reads a valid bundle and reports nothing", () => {
    const result = writeCapture({
      agentDir: agent,
      retention: RETENTION,
      bundle: bundle(),
    });
    expect(result.ok).toBe(true);
    const read = readCaptures(agent);
    expect(read.bundles).toHaveLength(1);
    expect(read.issues).toEqual([]);
  });

  it("names a future format as unsupported rather than reading it as this one", () => {
    const bundleValue = bundle() as unknown as Record<string, unknown>;
    seed(
      `${JSON.stringify({ ...bundleValue, version: "pi-permissions-capture/2" })}\n`,
    );
    const read = readCaptures(agent);
    expect(read.bundles).toHaveLength(0);
    expect(read.issues.map((issue) => issue.failure)).toEqual([
      "unsupported_version",
    ]);
  });

  it("distinguishes a hand-edited bundle from a line that is not JSON", () => {
    seed(`${JSON.stringify({ ...bundle(), identity: { requestId: "x" } })}\n`);
    seed("not json at all\n");
    const read = readCaptures(agent);
    expect(read.issues.map((issue) => issue.failure)).toEqual([
      "malformed_bundle",
      "malformed_bundle",
    ]);
    expect(read.issues.map((issue) => issue.line)).toEqual([1, 2]);
  });

  it("refuses to write a bundle that does not validate", () => {
    const broken = {
      ...bundle(),
      context: { ...(bundle() as CaptureBundle).context, cwd: "relative/path" },
    };
    const result = writeCapture({
      agentDir: agent,
      retention: RETENTION,
      bundle: broken,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.issue.failure).toBe("malformed_bundle");
    expect(captureSegments(agent)).toHaveLength(0);
  });

  it("does not read through a symlinked capture directory", () => {
    const real = mkdtempSync(join(tmpdir(), "pi-permissions-outside-"));
    writeCapture({ agentDir: real, retention: RETENTION, bundle: bundle() });
    const link = join(agent, "pi-permissions");
    symlinkSync(real, link, "dir");
    const read = readCaptures(agent);
    expect(read.bundles).toHaveLength(0);
    expect(read.issues.map((issue) => issue.failure)).toEqual([
      "symlink_refused",
    ]);
    rmSync(real, { recursive: true, force: true });
  });

  it("does not write through a symlinked capture directory", () => {
    const real = mkdtempSync(join(tmpdir(), "pi-permissions-outside-"));
    symlinkSync(real, join(agent, "pi-permissions"), "dir");
    const result = writeCapture({
      agentDir: agent,
      retention: RETENTION,
      bundle: bundle(),
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.issue.failure).toBe("symlink_refused");
    expect(readdirSync(real)).toHaveLength(0);
    rmSync(real, { recursive: true, force: true });
  });

  it("ignores files that are not capture segments", () => {
    const directory = captureDirectory(agent);
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    writeFileSync(join(directory, "decisions.jsonl"), '{"a":1}\n');
    writeFileSync(join(directory, "notes.txt"), "hello\n");
    expect(captureSegments(agent)).toEqual([]);
    expect(readCaptures(agent).bundles).toEqual([]);
  });

  it("reads bundles across segments in write order", () => {
    // The ceiling is stated relative to the exact bundle size, so the test says
    // "two per file" rather than guessing at a byte count that drifts.
    // Bundles are written in canonical key order, so that — not JSON.stringify's
    // insertion order — is the size the file ceiling binds against.
    const size = canonical(bundle()).length + 1;
    const retention = { ...RETENTION, maxFileBytes: size * 2 };
    for (let index = 0; index < 4; index += 1)
      writeCapture({
        agentDir: agent,
        retention,
        bundle: bundle(),
      });
    const read = readCaptures(agent);
    expect(read.issues).toEqual([]);
    expect(read.bundles).toHaveLength(4);
    expect(new Set(read.bundles.map((entry) => entry.segment))).toEqual(
      new Set(captureSegments(agent)),
    );
    expect(read.bundles.map((entry) => entry.line)).toEqual([1, 2, 1, 2]);
  });
});
