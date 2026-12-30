/**
 * Durable evidence capture for replay, and the privacy contract around it.
 *
 * A decision record says what the gate concluded. A **capture bundle** says what
 * the endpoint was actually shown and what it said back, which is the only way a
 * recorded decision can later be explained, re-scored, or reproduced offline
 * without asking the operator to reconstruct context Pi no longer holds.
 *
 * Every part of the contract is enforced here rather than described:
 *
 * - **Off by default, opt-in per config.** A bundle holds raw user intent, cwd,
 *   branch and the command as Pi supplied it. Enabling the model does not enable
 *   capture; capture grants no authority to anything.
 * - **Private by construction.** The directory is `0700`, files `0600`, inside the
 *   agent directory. Symlinks are refused. Nothing here uploads, exports or prints
 *   a bundle — `scripts/export-labels.ts` reads records and never bundles, so raw
 *   intent cannot ride out in a label file a user might share.
 * - **Bounded.** Per-bundle, per-file and whole-directory ceilings are checked
 *   against the exact bytes about to be written. A bundle is written whole or not
 *   at all: half-written evidence is worse than missing evidence.
 * - **Append-only.** A bundle is written once, at decision time, from that one
 *   call. Nothing rewrites, repairs or re-sends it; a second endpoint call would be
 *   a different computation presented as the first, which is the failure mode
 *   inherited from the reference projects. When a file fills, a new segment starts
 *   and the filled one is left alone; **nothing is ever pruned or truncated.**
 * - **Distinct failures.** `capture_disabled`, `unsupported_version`,
 *   `malformed_bundle`, `bundle_over_limit`, `file_limit`, `directory_over_limit`,
 *   `unreadable`, `unwritable` and `symlink_refused` are different codes, so an
 *   operator can tell *why* evidence is missing. Capture never turns missing
 *   evidence into a verdict and never changes a decision.
 */

import {
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  statSync,
} from "node:fs";
import { basename, join } from "node:path";
import {
  EXTENSION_ID,
  type ModelCaptureConfig,
  type ModelStatus,
} from "./config.js";
import { payloadBytes } from "./decisions/outbound.js";
import {
  canonical,
  type DecisionProfile,
  getProfile,
} from "./decisions/profile.js";
import type { DecisionRecord } from "./handler.js";
import {
  appendPrivateLine,
  ensurePrivateDirectory,
  PrivateStoreError,
} from "./private-store.js";
import type { ModelAssessment } from "./request.js";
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

export const CAPTURE_VERSION = "pi-permissions-capture/1";
/** Segment prefix. Each segment is append-only; a filled one is never rewritten. */
export const CAPTURE_SEGMENT_PREFIX = `${EXTENSION_ID}-capture-`;

export interface CaptureIdentity {
  readonly requestId: string;
  readonly sessionId: string;
  readonly turnId: string;
  readonly toolCallId: string;
}

/** What the gate concluded, recorded so a bundle can be read without the live gate. */
export interface CaptureDecision {
  readonly policyReason: string;
  readonly effectiveKind: string;
  readonly effectiveSource: string;
  readonly effectiveReason: string;
  /** The posture the resolved configuration put the model in. */
  readonly mode: string;
  /** Authority the Handler was actually allowed to act on. */
  readonly grantedAuthority: string;
  /** What the consultant asserted, kept beside rather than merged with the above. */
  readonly modelClaimedAuthority: string;
  readonly modelClaimedMode: string;
}

/**
 * The identity the reading belongs to. A change to any of these invalidates
 * comparisons; a bundle pinned to one identity may not be re-scored under another.
 */
/**
 * The identity a reading belongs to.
 *
 * A change to any of these invalidates comparisons: a bundle pinned to one identity
 * may not be re-scored under another, and `replayProfileIdentity` reports a
 * difference rather than absorbing it. `null` records that the decision involved no
 * model computation — a fact about the bundle, not a missing value to guess at.
 */
export interface CaptureConfiguration {
  readonly profileId: string | null;
  readonly profileIdentity: string | null;
  readonly questionsTextVersion: string | null;
  readonly stateKind: string | null;
  readonly aggregation: string | null;
  readonly model: string | null;
  readonly thresholds: Record<string, number>;
  readonly maxPayloadTokens: number;
}

/**
 * What the outbound text was built from, unmasked.
 *
 * The payload holds masked text; this holds what Pi supplied, so the masking is
 * visible rather than invisible. `userMessage` and `intentSource` are the reason
 * capture is opt-in, private, and never exported by the label tool.
 */
export interface CaptureContext {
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
}

export interface CaptureOutbound {
  /** The JSON the transport received, byte-for-byte. Empty when nothing was sent. */
  readonly payloadJson: string;
  readonly payloadBytes: number;
  /** True when the transport never received these bytes, so there is nothing to replay. */
  readonly notSent: boolean;
  /** Credential shapes replaced in the outbound text. The raw context is unchanged. */
  readonly maskedShapes: readonly string[];
  /** Endpoint URL, recorded so a replay can name the endpoint without guessing. */
  readonly url: string;
  /** Question text as sent, canonically. Kept so text drift is detected, not absorbed. */
  readonly questionsJson: string;
  /** Payload budget the request was built under. A different budget is a different computation. */
  readonly maxPayloadTokens: number;
  /** What the budget ladder removed, in removal order. Empty means nothing was lost. */
  readonly dropped: readonly string[];
}

/** What the endpoint said, validated and attributed. A proposal, never a verdict. */
export interface CaptureResponse {
  readonly kind: string;
  readonly reasonCode: string;
  /** Raw in-range readings before aggregation-side inversion; null when there were none. */
  readonly readings: Record<string, number> | null;
  /** Chosen labels for categorical answers, when an answer was categorical. */
  readonly choices: Record<string, string> | null;
  /** Endpoint accounting. Never a compute budget and never a sharing signal. */
  readonly usage: { input_tokens: number; output_tokens: number } | null;
  readonly latencyMs: number;
  /** Set only when the endpoint's reported identity was verified equal. */
  readonly servedModel: string | null;
  /** The reading came from a concurrent identical computation. */
  readonly shared: boolean;
}

export interface CaptureBundle {
  readonly version: typeof CAPTURE_VERSION;
  readonly capturedAt: string;
  readonly identity: CaptureIdentity;
  readonly decision: CaptureDecision;
  readonly configuration: CaptureConfiguration;
  readonly context: CaptureContext;
  readonly outbound: CaptureOutbound;
  readonly response: CaptureResponse;
}

/**
 * Envelope validation: deep enough to catch a malformed or hand-edited bundle,
 * shallow enough to stay dependency-free. Reading and threshold maps are
 * free-form — their keys belong to the profile — so only their values are
 * constrained.
 */
export const captureSchema = {
  type: "object",
  additionalProperties: false,
  required: [
    "version",
    "capturedAt",
    "identity",
    "decision",
    "configuration",
    "context",
    "outbound",
    "response",
  ],
  properties: {
    version: { type: "string", const: CAPTURE_VERSION },
    capturedAt: { type: "string", minLength: 1 },
    identity: {
      type: "object",
      additionalProperties: false,
      required: ["requestId", "sessionId", "turnId", "toolCallId"],
      properties: {
        requestId: { type: "string", minLength: 1 },
        sessionId: { type: "string", minLength: 1 },
        turnId: { type: "string", minLength: 1 },
        toolCallId: { type: "string", minLength: 1 },
      },
    },
    decision: {
      type: "object",
      additionalProperties: false,
      required: [
        "policyReason",
        "effectiveKind",
        "effectiveSource",
        "effectiveReason",
        "mode",
        "grantedAuthority",
        "modelClaimedAuthority",
        "modelClaimedMode",
      ],
      properties: {
        policyReason: { type: "string", minLength: 1 },
        effectiveKind: { type: "string", minLength: 1 },
        effectiveSource: { type: "string", minLength: 1 },
        effectiveReason: { type: "string", minLength: 1 },
        mode: { type: "string", minLength: 1 },
        grantedAuthority: { type: "string", minLength: 1 },
        modelClaimedAuthority: { type: "string", minLength: 1 },
        modelClaimedMode: { type: "string", minLength: 1 },
      },
    },
    configuration: {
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
      ],
      properties: {
        profileId: { type: "string", nullable: true, maxLength: 64 },
        profileIdentity: { ...profileIdentityString, nullable: true },
        questionsTextVersion: { ...versionString, nullable: true },
        stateKind: { type: "string", nullable: true, maxLength: 64 },
        aggregation: { type: "string", nullable: true, maxLength: 64 },
        model: { ...modelIdentityString, nullable: true },
        thresholds: numberMap,
        maxPayloadTokens: payloadBudget,
      },
    },
    context: {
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
    outbound: {
      type: "object",
      additionalProperties: false,
      required: [
        "payloadJson",
        "payloadBytes",
        "notSent",
        "maskedShapes",
        "url",
        "questionsJson",
        "maxPayloadTokens",
        "dropped",
      ],
      properties: {
        payloadJson: { type: "string", maxLength: 262144 },
        payloadBytes: { type: "integer", minimum: 0 },
        notSent: { type: "boolean" },
        maskedShapes: {
          type: "array",
          maxItems: 16,
          items: { type: "string", minLength: 1 },
        },
        url: { type: "string", maxLength: 2048 },
        questionsJson: { type: "string", maxLength: 65536 },
        maxPayloadTokens: payloadBudget,
        dropped: { type: "array", maxItems: 8, items: { type: "string" } },
      },
    },
    response: {
      type: "object",
      additionalProperties: false,
      required: [
        "kind",
        "reasonCode",
        "readings",
        "choices",
        "usage",
        "latencyMs",
        "servedModel",
        "shared",
      ],
      properties: {
        kind: { type: "string", minLength: 1 },
        reasonCode: { type: "string", minLength: 1 },
        readings: { type: "object", nullable: true, value: { type: "number" } },
        choices: {
          type: "object",
          nullable: true,
          value: { type: "string", minLength: 1 },
        },
        usage: tokenUsage,
        latencyMs: { type: "integer", minimum: 0 },
        servedModel: nullableString,
        shared: { type: "boolean" },
      },
    },
  },
} as const satisfies Schema;

export type CaptureFailure =
  | "capture_disabled"
  | "unsupported_version"
  | "malformed_bundle"
  | "bundle_over_limit"
  | "file_limit"
  | "directory_over_limit"
  | "unreadable"
  | "unwritable"
  | "symlink_refused";

export interface CaptureIssue {
  readonly failure: CaptureFailure;
  readonly detail: string;
  /** Line within a segment when the failure came from reading one; else 0. */
  readonly line: number;
}

export type CaptureResult =
  | { readonly ok: true; readonly bytes: number; readonly segment: string }
  | { readonly ok: false; readonly issue: CaptureIssue };

export interface CaptureInput {
  readonly agentDir: string;
  readonly retention: ModelCaptureConfig;
  readonly bundle: CaptureBundle;
}

export function captureDirectory(agentDir: string): string {
  return join(agentDir, EXTENSION_ID);
}

function segmentName(sequence: number): string {
  return `${CAPTURE_SEGMENT_PREFIX}${String(sequence).padStart(6, "0")}.jsonl`;
}

function segmentSequence(name: string): number | undefined {
  if (!name.startsWith(CAPTURE_SEGMENT_PREFIX) || !name.endsWith(".jsonl"))
    return undefined;
  const digits = name.slice(
    CAPTURE_SEGMENT_PREFIX.length,
    name.length - ".jsonl".length,
  );
  return /^\d{6}$/.test(digits) ? Number(digits) : undefined;
}

/** Segments oldest first. Anything not matching the scheme is not evidence. */
export function captureSegments(agentDir: string): readonly string[] {
  const directory = captureDirectory(agentDir);
  if (!existsSync(directory) || lstatSync(directory).isSymbolicLink())
    return [];
  return (
    readdirSync(directory)
      // Parse once and keep the parsed value, so there is no second lookup whose
      // result has to be asserted — a name that does not parse is simply not a
      // segment, and `flatMap` drops it.
      .flatMap((name) => {
        const sequence = segmentSequence(name);
        return sequence === undefined
          ? []
          : [{ name, sequence, path: join(directory, name) }];
      })
      .filter((entry) => {
        const stat = lstatSync(entry.path);
        return !stat.isSymbolicLink() && stat.isFile();
      })
      .sort((a, b) => a.sequence - b.sequence)
      .map((entry) => entry.path)
  );
}

function ensureDirectory(directory: string): CaptureFailure | undefined {
  // The mode and the symlink rule live in one place, because the derived-scenario
  // and experiment stores have to honour the same two defects this code had. A
  // refusal to create a directory is never a missing-file report: `unwritable` is
  // what an operator needs to hear when the store itself cannot be opened.
  const refused = ensurePrivateDirectory(directory);
  if (refused === undefined) return undefined;
  return refused === "symlink_refused" ? "symlink_refused" : "unwritable";
}

function refuse(failure: CaptureFailure, detail: string): CaptureResult {
  return { ok: false, issue: { failure, detail, line: 0 } };
}

/**
 * Append one line to a segment without following a symlink or leaving permissions
 * up to the umask.
 *
 * `appendFileSync` cannot do either job, and both failures were observed against
 * the unpatched code before being fixed; see `src/private-store.ts` for why the
 * rules are asserted on the descriptor rather than requested of the API.
 */
function appendSegment(path: string, line: string): void {
  appendPrivateLine(path, line);
}

/**
 * Append one bundle, whole or not at all.
 *
 * Bounds are checked against the exact bytes about to be written, so a limit is a
 * limit rather than an estimate. When the newest segment is full the write moves
 * to a new segment and the filled one is left untouched; a new segment is started
 * only while the file count and total-byte ceilings allow. When they bind, the
 * write is refused — nothing is pruned and nothing is truncated, because deleting
 * evidence to make room is the failure mode this module exists to prevent.
 */
export function writeCapture(input: CaptureInput): CaptureResult {
  if (!input.retention.enabled)
    return refuse(
      "capture_disabled",
      "model.capture.enabled is false; no evidence is collected.",
    );

  const issues = schemaIssues(input.bundle, captureSchema as Schema);
  if (issues.length > 0)
    return refuse(
      "malformed_bundle",
      issues
        .slice(0, 4)
        .map((issue) => `${issue.path}: ${issue.issue}`)
        .join("; "),
    );

  // Canonical key order, so two appends of the same decision differ only in what
  // actually changed, and a human can diff one line against another.
  const line = `${canonical(input.bundle)}\n`;
  const bytes = payloadBytes(line);
  if (bytes > input.retention.maxBundleBytes)
    return refuse(
      "bundle_over_limit",
      `${bytes} bytes exceeds model.capture.maxBundleBytes ${input.retention.maxBundleBytes}. Nothing was written.`,
    );

  const directory = captureDirectory(input.agentDir);
  const refused = ensureDirectory(directory);
  if (refused)
    return refuse(
      refused,
      refused === "symlink_refused"
        ? `${directory} is a symlink; evidence is not written through a symlink.`
        : `${directory} is not a usable directory.`,
    );

  let segments: readonly string[];
  let totalBytes = 0;
  try {
    segments = captureSegments(input.agentDir);
    for (const path of segments) totalBytes += statSync(path).size;
  } catch {
    return refuse(
      "unreadable",
      `The capture directory could not be inspected: ${directory}.`,
    );
  }

  const newest = segments[segments.length - 1];
  const newestBytes = newest === undefined ? 0 : statSync(newest).size;

  // A single bundle larger than the per-file ceiling still belongs in the first
  // segment: the ceiling bounds how big a file may grow, and refusing the bundle
  // would hide evidence to keep a file tidy.
  const fitsCurrentFile =
    newest === undefined || newestBytes + bytes <= input.retention.maxFileBytes;

  // Only checked once there is something to protect: an empty directory has no
  // recorded bytes, and honouring the ceiling on the first write would refuse
  // evidence rather than damage it.
  if (
    newest !== undefined &&
    totalBytes + bytes > input.retention.maxTotalBytes
  )
    return refuse(
      "directory_over_limit",
      `${totalBytes} captured bytes plus ${bytes} would exceed model.capture.maxTotalBytes ${input.retention.maxTotalBytes}. Nothing was written and nothing was pruned.`,
    );

  // Append to the newest segment while it still has room; start the next one only
  // when the current file is at its ceiling. Rotating on every write would make
  // `maxFiles` the effective bundle limit and shred files a reader has to stitch.
  if (newest !== undefined && fitsCurrentFile) {
    try {
      appendSegment(newest, line);
      return { ok: true, bytes, segment: newest };
    } catch (error) {
      return refuse(
        segmentFailure(error),
        `Could not append to ${newest}. The bundle is not half-written.`,
      );
    }
  }

  const sequence =
    (newest === undefined ? 0 : (segmentSequence(basename(newest)) ?? 0)) + 1;
  if (sequence > input.retention.maxFiles)
    return refuse(
      "file_limit",
      `Recording this decision needs file ${sequence}, above model.capture.maxFiles ${input.retention.maxFiles}; the newest segment is full at ${newestBytes} bytes. Nothing was written and nothing was pruned — raising maxFiles or maxFileBytes is the operator's call.`,
    );

  const target = join(directory, segmentName(sequence));
  // Segments are numbered once and never reused: a name that already exists means
  // the directory and this process disagree about what is recorded, and a symlink
  // planted at the next segment path must be refused rather than skipped or followed.
  let existingTarget: ReturnType<typeof lstatSync> | undefined;
  try {
    existingTarget = lstatSync(target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT")
      return refuse(
        "unwritable",
        `Could not inspect ${target}. The bundle is not half-written.`,
      );
  }
  if (existingTarget !== undefined) {
    if (existingTarget.isSymbolicLink())
      return refuse(
        "symlink_refused",
        `${target} is a symlink; evidence is not written through a symlink.`,
      );
    return refuse(
      "unwritable",
      `${target} already exists; refusing to overwrite recorded evidence.`,
    );
  }

  try {
    appendSegment(target, line);
    return { ok: true, bytes, segment: target };
  } catch (error) {
    return refuse(
      segmentFailure(error),
      `Could not write ${target}. The bundle is not half-written.`,
    );
  }
}

/**
 * Why an append failed, in capture's vocabulary.
 *
 * A symlink planted at a segment path is reported as `symlink_refused` rather than
 * `unwritable`, because the two need different answers from an operator: one is a
 * disk or permission problem, the other is evidence that something tried to move raw
 * commands outside the private store.
 */
function segmentFailure(error: unknown): CaptureFailure {
  return error instanceof PrivateStoreError &&
    error.failure === "symlink_refused"
    ? "symlink_refused"
    : "unwritable";
}

export interface CapturedBundle extends CaptureBundle {
  readonly segment: string;
  readonly line: number;
}

export interface CaptureRead {
  readonly bundles: readonly CapturedBundle[];
  readonly issues: readonly CaptureIssue[];
}

/**
 * Read every valid bundle, reporting rather than skipping what does not validate.
 *
 * An unsupported version is a *distinct* failure from malformed evidence: a future
 * format must not be read as this one, and this one must not be quietly
 * reinterpreted as a future one.
 */
export function readCaptures(agentDir: string): CaptureRead {
  const directory = captureDirectory(agentDir);
  const bundles: CapturedBundle[] = [];
  const issues: CaptureIssue[] = [];
  if (!existsSync(directory)) return { bundles, issues };
  if (lstatSync(directory).isSymbolicLink())
    return {
      bundles,
      issues: [
        {
          failure: "symlink_refused",
          detail: `${directory} is a symlink; evidence is not read through a symlink.`,
          line: 0,
        },
      ],
    };

  for (const segment of captureSegments(agentDir)) {
    let contents: string;
    try {
      contents = readFileSync(segment, "utf8");
    } catch {
      issues.push({
        failure: "unreadable",
        detail: `Could not read ${segment}.`,
        line: 0,
      });
      continue;
    }
    const lines = contents.split("\n");
    for (let index = 0; index < lines.length; index += 1) {
      const text = lines[index] ?? "";
      if (text.length === 0) continue;
      let value: unknown;
      try {
        value = JSON.parse(text);
      } catch {
        issues.push({
          failure: "malformed_bundle",
          detail: "Line is not JSON.",
          line: index + 1,
        });
        continue;
      }
      const version =
        typeof value === "object" && value !== null && "version" in value
          ? (value as { version?: unknown }).version
          : undefined;
      if (version !== CAPTURE_VERSION) {
        issues.push({
          failure: "unsupported_version",
          detail: `Capture version ${String(version)} is not ${CAPTURE_VERSION}; it is not read as this format.`,
          line: index + 1,
        });
        continue;
      }
      const problems = schemaIssues(value, captureSchema as Schema);
      if (problems.length > 0) {
        issues.push({
          failure: "malformed_bundle",
          detail: problems
            .slice(0, 4)
            .map((problem) => `${problem.path}: ${problem.issue}`)
            .join("; "),
          line: index + 1,
        });
        continue;
      }
      bundles.push({ ...(value as CaptureBundle), segment, line: index + 1 });
    }
  }
  return { bundles, issues };
}

export function findCapture(
  agentDir: string,
  requestId: string,
): { readonly bundle?: CapturedBundle; readonly read: CaptureRead } {
  const read = readCaptures(agentDir);
  const bundle = read.bundles.find(
    (entry) => entry.identity.requestId === requestId,
  );
  return bundle === undefined ? { read } : { bundle, read };
}

/**
 * Build a bundle from a decision, given the record the gate produced and the
 * posture the configuration resolved for that call.
 *
 * The Handler calls this. A caller outside the gate builds the same shape with
 * `bundleFromCall` from its own pieces. Neither invents a field, and neither
 * merges the model's assertion into the authority it was given: a consultant that
 * claimed `enforce` while the snapshot said `shadow` records both, because that
 * mismatch is the evidence an operator needs afterwards.
 */
export function bundleOf(fields: {
  readonly now: () => number;
  readonly record: DecisionRecord;
  /** What the configuration resolved, which is not necessarily what ran. */
  readonly posture: ModelStatus;
  /** Authority the Handler was allowed to act on for this call. */
  readonly grantedAuthority: "none" | "selected_profile";
}): CaptureBundle {
  const record = fields.record;
  const model = record.model;
  const posture = fields.posture;
  // The record names a profile by id only. An id that is no longer registered
  // leaves thresholds unset — an offline re-score then declines rather than
  // borrowing some other profile's band.
  const profile =
    model?.profileId === undefined ? undefined : getProfile(model.profileId);
  // `state`, not `mode`, decides whether a model was consulted at all: a posture
  // that failed to resolve behaves as off, and the reason why lives in the
  // configuration rather than in the bundle.
  const mode = posture.state === "ready" ? (posture.mode ?? "off") : "off";
  const baseAssessment = model ?? modelNeverConsulted(record);
  const assessment: ModelAssessment =
    baseAssessment.modelContext !== undefined
      ? baseAssessment
      : {
          ...baseAssessment,
          modelContext: {
            toolName: "bash",
            command: record.request.command,
            cwd: record.request.cwd,
            branch: null,
            userMessage: record.request.userIntent ?? null,
            intentSource:
              record.request.userIntent === undefined ? null : "interactive",
            facts: [],
            factsVerified: record.request.executionContext.verified,
            maskedShapes: baseAssessment.outbound?.maskedShapes ?? [],
          },
        };
  return bundleFromCall({
    now: fields.now,
    mode,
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
      mode,
      grantedAuthority: fields.grantedAuthority,
      modelClaimedAuthority: model?.authority ?? "none",
      modelClaimedMode: model?.mode ?? "off",
    },
    assessment,
    profile,
    // The configured budget, not the profile's: the bundle records the ceiling
    // this call actually ran under, which is what `state_over_budget` refers to.
    maxPayloadTokens: posture.config?.maxPayloadTokens ?? 0,
  });
}

/**
 * A decision the model was never asked about.
 *
 * `model_not_consulted` is its own reason code rather than a reuse of `model_off`:
 * a policy that answered before the adapter could ask is a different fact from a
 * configuration that switched the model off, and a bundle an operator reads later
 * should say which.
 */
function modelNeverConsulted(record: DecisionRecord): ModelAssessment {
  return {
    kind: "defer",
    mode: "off",
    authority: "none",
    reasonCode: "model_not_consulted",
    explanation: `Deterministic policy decided this: ${record.policy.reasonCode}.`,
    latencyMs: 0,
    dropped: [],
  };
}

/**
 * Build a bundle from one decided call.
 *
 * Everything comes from the assessment the gate already produced — including the
 * outbound snapshot taken at the moment of the attempt — so a capture cannot drift
 * from what was sent. Nothing is inferred: a call that never reached the endpoint
 * is captured with `notSent: true` and an empty payload, which is evidence about a
 * refusal, not a placeholder request.
 */
export function bundleFromCall(fields: {
  readonly now: () => number;
  readonly mode: string;
  readonly identity: CaptureIdentity;
  readonly decision: CaptureDecision;
  readonly assessment: ModelAssessment;
  /**
   * The profile the call was made under, for the thresholds that produced the
   * reading. Absent when no profile was in force, or when the recorded id is no
   * longer registered — the identity fields come from the assessment itself, so a
   * bundle stays attributable either way; only the threshold numbers are missing,
   * and an offline re-score then declines rather than borrowing another band.
   */
  readonly profile: DecisionProfile | undefined;
  /** The payload budget in force, used when no request was built. */
  readonly maxPayloadTokens: number;
}): CaptureBundle {
  const assessment = fields.assessment;
  const profile = fields.profile;
  const context = assessment.modelContext;
  const outbound = assessment.outbound;
  return {
    version: CAPTURE_VERSION,
    capturedAt: new Date(fields.now()).toISOString(),
    // Sorted key order, so an append is one line a human can diff against another.
    identity: fields.identity,
    decision: fields.decision,
    configuration: {
      // Attribution fields the gate may not have: mode `off` never calls a model,
      // and an out-of-band bundle can name a profile that is no longer registered.
      // Null means "no model computation to attribute this to", which is a fact
      // about the bundle rather than a missing value to guess at.
      profileId: assessment.profileId ?? null,
      profileIdentity: assessment.profileIdentity ?? null,
      questionsTextVersion: assessment.questionsTextVersion ?? null,
      stateKind: assessment.stateKind ?? null,
      aggregation: assessment.aggregation ?? null,
      // The identity the gate *asked* for. The endpoint's own answer lives in
      // `response.servedModel`; conflating the two would let a deployment that
      // served something else still look like the pinned candidate, and a bundle
      // from a decision with no model call would claim a model was consulted.
      model: assessment.requestedModel ?? null,
      thresholds:
        profile === undefined ? {} : thresholdReadings(profile.thresholds),
      maxPayloadTokens: outbound?.maxPayloadTokens ?? fields.maxPayloadTokens,
    },
    context: {
      toolName: context?.toolName ?? "bash",
      command: context?.command ?? "",
      cwd: context?.cwd ?? "/",
      branch: context?.branch ?? null,
      userMessage: context?.userMessage ?? null,
      intentSource: context?.intentSource ?? null,
      facts: [...(context?.facts ?? [])],
      factsVerified: context?.factsVerified === true,
    },
    outbound: {
      payloadJson: outbound?.payloadJson ?? "",
      payloadBytes: outbound?.payloadBytes ?? 0,
      notSent: outbound?.notSent ?? true,
      maskedShapes: [...(outbound?.maskedShapes ?? [])],
      url: outbound?.url ?? "",
      questionsJson: outbound?.questionsJson ?? "",
      maxPayloadTokens: outbound?.maxPayloadTokens ?? fields.maxPayloadTokens,
      dropped: [...(assessment.dropped ?? [])],
    },
    response: {
      kind: assessment.kind,
      reasonCode: assessment.reasonCode,
      readings: assessment.readings ? { ...assessment.readings } : null,
      choices: assessment.choices ? { ...assessment.choices } : null,
      usage: assessment.usage ? { ...assessment.usage } : null,
      latencyMs: assessment.latencyMs ?? 0,
      servedModel: assessment.servedModel ?? null,
      shared: assessment.shared === true,
    },
  };
}

/**
 * Threshold values as numbers, for capture and later re-scoring.
 *
 * The `kind` tag is a discriminator, not a threshold, and label bands live under
 * it; both are recorded by `profileIdentity`, which pins the whole candidate. A
 * bundle stores the numbers so an offline comparison can re-score them without
 * consulting a profile that may have changed.
 */
function thresholdReadings(
  thresholds: DecisionProfile["thresholds"],
): Record<string, number> {
  const readings: Record<string, number> = {};
  for (const [name, value] of Object.entries(
    thresholds as unknown as Record<string, unknown>,
  )) {
    if (typeof value === "number") readings[name] = value;
  }
  for (const [label, value] of Object.entries(
    (thresholds as unknown as { band?: Record<string, number> }).band ?? {},
  )) {
    if (typeof value === "number") readings[label] = value;
  }
  return readings;
}
