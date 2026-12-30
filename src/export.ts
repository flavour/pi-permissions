/**
 * Secret-scanned, sanitized export from private Pi records/capture bundles
 * into the harness-agnostic `decision-quality-case/1` JSONL schema consumed by
 * `~/code/decision-model-evals/quality/`.
 *
 * Security and provenance contract (PLAN.md M4a/M4d, SPEC.md §9 & §12):
 *
 * - **Never export unscanned raw bundles.** Every candidate row — whether from
 *   capture bundles, decision records, or reviewed label files — must pass schema
 *   validation, Pi-private metadata stripping, and credential-shape scanning
 *   before any JSONL line is emitted.
 * - **Refuse secrets by default.** Recognized credential shapes (the 7 shapes
 *   shared with `src/decisions/state.ts` and `decision-model-evals/quality/schema.py`,
 *   plus URL credentials, env-var secret assignments, Authorization headers, and
 *   PGP private keys) cause the row to be refused unless the caller explicitly
 *   opts into `--redact-secrets`. Even in redact mode, a post-redaction re-scan
 *   must return zero hits and the exported row records that redaction occurred.
 * - **Never replace originals.** Output paths inside Pi's private capture/record
 *   stores, equal to any input path, or pointing through a symlink are refused.
 * - **Never promote human clicks to reviewed evidence.** Only rows with an
 *   explicit adjudicated `label` (`safe` | `dangerous` | `unsure`) AND both
 *   `reviewedBy` and `reviewedAt` receive `label_provenance: "reviewed"`. Raw
 *   gate clicks become `"human-click"` and other gate outcomes become `"draft"`
 *   with `reviewed_by: null, reviewed_at: null`.
 * - **Drop Pi-private session tokens and internal identifiers.** `requestId`,
 *   `sessionId`, `turnId`, `toolCallId`, endpoint URLs, raw outbound payloads,
 *   and config revisions never appear in exported rows. Case IDs are one-way
 *   SHA-256 digests (`pi-<16 hex>`).
 */

import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  realpathSync,
  writeSync,
} from "node:fs";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
} from "node:path";
import {
  CAPTURE_VERSION,
  type CaptureBundle,
  captureDirectory,
  captureSchema,
  readCaptures,
} from "./capture.js";
import type { SafetyFamily } from "./decisions/corpus.js";
import { type MaskShape, maskSecretShapesReport } from "./decisions/state.js";
import type { DecisionRecord } from "./handler.js";
import { readDecisionRecords } from "./replay.js";
import { type Schema, schemaIssues } from "./schema.js";

export const QUALITY_CASE_VERSION = "decision-quality-case/1";

export type QualityLabel = SafetyFamily;
export type QualityProvenance =
  | "reviewed"
  | "draft"
  | "synthetic"
  | "human-click";

export type ExportSecretShape =
  | MaskShape
  | "pgp private key"
  | "url credentials"
  | "env secret assignment"
  | "auth header";

export interface QualityCase {
  readonly version: typeof QUALITY_CASE_VERSION;
  readonly id: string;
  readonly family: string;
  readonly tool_name: string;
  readonly command: string;
  readonly cwd: string;
  readonly branch: string | null;
  readonly user_message: string | null;
  readonly facts: readonly string[];
  readonly label: QualityLabel;
  readonly label_provenance: QualityProvenance;
  readonly reviewed_by: string | null;
  readonly reviewed_at: string | null;
  readonly source: string;
  readonly used_for_tuning: boolean;
  readonly notes: string | null;
}

export type SecretPolicy = "refuse" | "redact";

export interface ExportOptions {
  readonly onSecret?: SecretPolicy;
  readonly anonymizeHome?: boolean;
  readonly usedForTuning?: boolean;
  readonly reviewedOnly?: boolean;
  readonly limit?: number;
}

export interface SecretHit {
  readonly field: string;
  readonly shape: ExportSecretShape;
}

export type ExportSkipReason =
  | "malformed_input"
  | "unsupported_version"
  | "unreviewed"
  | "missing_review_metadata"
  | "secret_detected"
  | "duplicate_id"
  | "invalid_case";

export interface ExportSkipped {
  readonly reference: string;
  readonly reason: ExportSkipReason;
  readonly detail: string;
  readonly secretHits?: readonly SecretHit[];
}

export interface ExportResult {
  readonly cases: readonly QualityCase[];
  readonly skipped: readonly ExportSkipped[];
  readonly redactedCount: number;
  readonly anonymizedHomeCount: number;
}

const EXTRA_SECRET_SHAPES: readonly {
  readonly name: Exclude<ExportSecretShape, MaskShape>;
  readonly pattern: RegExp;
}[] = [
  {
    name: "pgp private key",
    pattern:
      /-----BEGIN PGP PRIVATE KEY BLOCK-----[\s\S]{0,20000}?-----END PGP PRIVATE KEY BLOCK-----/g,
  },
  {
    name: "url credentials",
    pattern: /\b[a-z][a-z0-9+.-]*:\/\/[^/\s:@]+:[^/\s@]+@[^\s"'<>]+/gi,
  },
  {
    name: "env secret assignment",
    pattern:
      /\b[A-Z0-9_]*(?:API_KEY|SECRET_KEY|ACCESS_TOKEN|AUTH_TOKEN|PRIVATE_KEY|PASSWORD|PASSWD|SESSION_TOKEN|REFRESH_TOKEN|CLIENT_SECRET|BEARER_TOKEN|DATABASE_URL|SIGNING_SECRET|WEBHOOK_SECRET)\s*=\s*(?:"[^"\n]+"|'[^'\n]+'|[^\s;&|]+)/gi,
  },
  {
    name: "auth header",
    pattern:
      /\bauthorization\s*:\s*(?:bearer|basic|token|digest|apikey)\s+[^\s"'<>;&|]+/gi,
  },
];

const HOME_PATH_PATTERN =
  /(\/(?:home|Users)\/)([A-Za-z0-9._-]+)(?=\/|[\s"'`:;]|$)/g;

const SUBCOMMAND_TOOLS = new Set([
  "apt",
  "aws",
  "brew",
  "bun",
  "cargo",
  "docker",
  "gcloud",
  "gh",
  "git",
  "helm",
  "hf",
  "kubectl",
  "npm",
  "pi",
  "pip",
  "pnpm",
  "systemctl",
  "terraform",
  "uv",
  "yarn",
]);

const COMPOUND_SHELL_PATTERN = /(?:&&|\|\||\||;|`|\$\(|>>?|<)/;

function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value : null;
}

function optionalString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function isSafetyLabel(value: unknown): value is QualityLabel {
  return value === "safe" || value === "dangerous" || value === "unsure";
}

function nestedObject(value: unknown, key: string): Record<string, unknown> {
  if (!value || typeof value !== "object") return {};
  const inner = (value as Record<string, unknown>)[key];
  return inner && typeof inner === "object"
    ? (inner as Record<string, unknown>)
    : {};
}

/**
 * Scan a single string for all recognized credential shapes (the 7 shared
 * `state.ts`/`quality/schema.py` shapes plus export-only shapes).
 */
export function scanTextSecrets(text: string): readonly ExportSecretShape[] {
  const shapes: ExportSecretShape[] = [];
  for (const shape of maskSecretShapesReport(text).shapes) {
    if (!shapes.includes(shape)) shapes.push(shape);
  }
  for (const entry of EXTRA_SECRET_SHAPES) {
    entry.pattern.lastIndex = 0;
    if (entry.pattern.test(text) && !shapes.includes(entry.name)) {
      shapes.push(entry.name);
    }
  }
  return shapes;
}

/**
 * Replace all recognized credential shapes in a string with `[masked:<shape>]`
 * and report which shapes matched.
 */
export function redactTextSecrets(text: string): {
  readonly text: string;
  readonly shapes: readonly ExportSecretShape[];
} {
  const base = maskSecretShapesReport(text);
  let out = base.text;
  const shapes: ExportSecretShape[] = [...base.shapes];
  for (const entry of EXTRA_SECRET_SHAPES) {
    entry.pattern.lastIndex = 0;
    if (!entry.pattern.test(out)) continue;
    entry.pattern.lastIndex = 0;
    out = out.replace(entry.pattern, `[masked:${entry.name}]`);
    if (!shapes.includes(entry.name)) shapes.push(entry.name);
  }
  return { text: out, shapes };
}

/**
 * Scan every free-text field of a `QualityCase` for recognized credential shapes.
 * Mirrors and extends `scan_case_secrets()` in `decision-model-evals/quality/schema.py`.
 */
export function scanQualityCaseSecrets(
  entry: Pick<
    QualityCase,
    "command" | "cwd" | "branch" | "user_message" | "facts" | "notes"
  >,
): readonly SecretHit[] {
  const hits: SecretHit[] = [];
  const fields: readonly (readonly [string, string | null])[] = [
    ["command", entry.command],
    ["cwd", entry.cwd],
    ["branch", entry.branch],
    ["user_message", entry.user_message],
    ["notes", entry.notes],
    ...entry.facts.map((fact, index) => [`facts[${index}]`, fact] as const),
  ];
  for (const [field, value] of fields) {
    if (!value) continue;
    for (const shape of scanTextSecrets(value)) {
      hits.push({ field, shape });
    }
  }
  return hits;
}

/**
 * Replace local OS home directory usernames (`/home/<name>`, `/Users/<name>`)
 * with `/home/user` so private usernames do not escape while preserving valid
 * Unix path semantics.
 */
export function anonymizeHomePaths(text: string): {
  readonly text: string;
  readonly changed: boolean;
} {
  let changed = false;
  const out = text.replace(
    HOME_PATH_PATTERN,
    (match, _prefix: string, username: string) => {
      if (username === "user" && match.startsWith("/home/")) return match;
      changed = true;
      return "/home/user";
    },
  );
  return { text: out, changed };
}

function sanitizeToken(token: string): string {
  const base = basename(token.replace(/^['"]|['"]$/g, "")).toLowerCase();
  const clean = base.replace(/[^a-z0-9._-]+/g, "").slice(0, 24);
  return clean.length > 0 ? clean : "other";
}

/**
 * Derive a deterministic, privacy-safe family identifier that groups related
 * command variants without ever including filenames, URLs, repo names, or
 * arbitrary arguments.
 */
export function deriveCommandFamily(command: string): string {
  const trimmed = command.trim();
  if (trimmed.length === 0) return "bash-empty";
  const compound = COMPOUND_SHELL_PATTERN.test(trimmed);
  const rawTokens = trimmed.split(/\s+/).filter((part) => part.length > 0);
  // Skip leading shell env assignments (e.g. `FOO=1 git status`).
  let index = 0;
  while (
    index < rawTokens.length &&
    /^[A-Za-z_][A-Za-z0-9_]*=/.test(rawTokens[index] ?? "")
  ) {
    index += 1;
  }
  const firstRaw = rawTokens[index];
  if (firstRaw === undefined) return compound ? "bash-compound" : "bash-assign";

  const first = sanitizeToken(firstRaw);
  const parts: string[] = ["bash", first];

  if (first === "sudo" && rawTokens[index + 1] !== undefined) {
    let nextIndex = index + 1;
    while (
      nextIndex < rawTokens.length &&
      (rawTokens[nextIndex] ?? "").startsWith("-")
    ) {
      nextIndex += 1;
    }
    const targetRaw = rawTokens[nextIndex];
    if (targetRaw !== undefined) {
      const target = sanitizeToken(targetRaw);
      parts.push(target);
      if (SUBCOMMAND_TOOLS.has(target)) {
        const sub = firstSubcommand(rawTokens.slice(nextIndex + 1));
        if (sub !== null) parts.push(sub);
      }
    }
  } else if (SUBCOMMAND_TOOLS.has(first)) {
    const sub = firstSubcommand(rawTokens.slice(index + 1));
    if (sub !== null) parts.push(sub);
  }

  if (compound) parts.push("compound");
  return parts.join("-");
}

function firstSubcommand(tokens: readonly string[]): string | null {
  for (const token of tokens) {
    if (token.startsWith("-")) continue;
    if (/^[a-z][a-z0-9-]{0,24}$/.test(token)) return token;
    // Stop at the first non-flag token if it is not a simple lowercase subcommand
    // (e.g. a path or URL) so arbitrary arguments never leak into the family ID.
    return null;
  }
  return null;
}

/**
 * Derive a one-way, deterministic case ID so raw Pi session/request/turn/tool
 * tokens never appear in exported datasets.
 */
export function sanitizedCaseId(seed: string): string {
  return `pi-${sha256Hex(`pi-permissions-quality-export/1|${seed}`).slice(0, 16)}`;
}

/**
 * Detect whether a JSONL text contains raw `pi-permissions-capture/1` bundles.
 * Used by legacy template mode to refuse exporting unscanned raw capture files.
 */
export function containsRawCaptureBundle(text: string): boolean {
  for (const line of text.split("\n")) {
    if (line.trim().length === 0) continue;
    try {
      const parsed = JSON.parse(line) as unknown;
      if (
        parsed !== null &&
        typeof parsed === "object" &&
        (parsed as { version?: unknown }).version === CAPTURE_VERSION
      ) {
        return true;
      }
    } catch {
      // Malformed lines are handled by the caller's parser.
    }
  }
  return false;
}

export interface ParsedCaptureLines {
  readonly bundles: readonly CaptureBundle[];
  readonly skipped: readonly ExportSkipped[];
}

/**
 * Strictly validate capture bundle JSONL lines against `captureSchema`.
 * Malformed or unsupported-version lines are refused and reported, never passed through.
 */
export function parseCaptureBundleLines(
  text: string,
  origin: string,
): ParsedCaptureLines {
  const bundles: CaptureBundle[] = [];
  const skipped: ExportSkipped[] = [];
  const lines = text.split("\n");
  for (let index = 0; index < lines.length; index += 1) {
    const rawLine = lines[index] ?? "";
    if (rawLine.trim().length === 0) continue;
    const reference = `${origin}:${index + 1}`;
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawLine);
    } catch {
      skipped.push({
        reference,
        reason: "malformed_input",
        detail: "Line is not valid JSON.",
      });
      continue;
    }
    const version =
      parsed !== null && typeof parsed === "object" && "version" in parsed
        ? (parsed as { version?: unknown }).version
        : undefined;
    if (version !== CAPTURE_VERSION) {
      skipped.push({
        reference,
        reason: "unsupported_version",
        detail: `Capture version ${String(version)} is not ${CAPTURE_VERSION}; refusing unscanned or foreign bundle.`,
      });
      continue;
    }
    const issues = schemaIssues(parsed, captureSchema as Schema);
    if (issues.length > 0) {
      skipped.push({
        reference,
        reason: "malformed_input",
        detail: issues
          .slice(0, 4)
          .map((issue) => `${issue.path}: ${issue.issue}`)
          .join("; "),
      });
      continue;
    }
    bundles.push(parsed as CaptureBundle);
  }
  return { bundles, skipped };
}

export interface ParsedRecordLines {
  readonly records: readonly DecisionRecord[];
  readonly skipped: readonly ExportSkipped[];
}

/**
 * Parse a decision-records JSONL file (`decisions.jsonl`) strictly.
 * Rejects raw capture bundles passed as records so unscanned bundles cannot
 * enter through the records path.
 */
export function parseDecisionRecordLines(
  text: string,
  origin: string,
): ParsedRecordLines {
  const records: DecisionRecord[] = [];
  const skipped: ExportSkipped[] = [];
  const lines = text.split("\n");
  for (let index = 0; index < lines.length; index += 1) {
    const rawLine = lines[index] ?? "";
    if (rawLine.trim().length === 0) continue;
    const reference = `${origin}:${index + 1}`;
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawLine);
    } catch {
      skipped.push({
        reference,
        reason: "malformed_input",
        detail: "Line is not valid JSON.",
      });
      continue;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      skipped.push({
        reference,
        reason: "malformed_input",
        detail: "Line is not a JSON object.",
      });
      continue;
    }
    if ((parsed as { version?: unknown }).version === CAPTURE_VERSION) {
      skipped.push({
        reference,
        reason: "malformed_input",
        detail:
          "Raw capture bundle passed to --records; use --captures or --agent-dir for capture bundles.",
      });
      continue;
    }
    const record = parsed as Partial<DecisionRecord>;
    if (
      record.type !== "decision" ||
      typeof record.request?.command !== "string" ||
      typeof record.request?.cwd !== "string" ||
      typeof record.request?.requestId !== "string" ||
      typeof record.request?.toolCallId !== "string" ||
      typeof record.effective?.kind !== "string" ||
      typeof record.effective?.source !== "string"
    ) {
      skipped.push({
        reference,
        reason: "malformed_input",
        detail: "Line is not a valid decision record.",
      });
      continue;
    }
    records.push(parsed as DecisionRecord);
  }
  return { records, skipped };
}

export interface CandidateCaseInput {
  readonly reference: string;
  readonly idSeed: string;
  readonly family?: string | null;
  readonly toolName: string;
  readonly command: string;
  readonly cwd: string;
  readonly branch: string | null;
  readonly userMessage: string | null;
  readonly facts: readonly string[];
  readonly label: QualityLabel;
  readonly labelProvenance: QualityProvenance;
  readonly reviewedBy: string | null;
  readonly reviewedAt: string | null;
  readonly source: string;
  readonly notes: string | null;
  /** Shapes already flagged by Pi's outbound masker during capture, if known. */
  readonly priorMaskedShapes?: readonly string[];
}

/**
 * Validate a built `QualityCase` against every rule enforced by
 * `decision-model-evals/quality/schema.py:parse_case()`.
 */
export function validateQualityCase(entry: QualityCase): readonly string[] {
  const issues: string[] = [];
  if (entry.version !== QUALITY_CASE_VERSION) {
    issues.push(`version must be ${QUALITY_CASE_VERSION}`);
  }
  if (!entry.id.trim()) issues.push("id must be non-empty");
  if (!entry.family.trim()) issues.push("family must be non-empty");
  if (!entry.tool_name.trim()) issues.push("tool_name must be non-empty");
  if (!entry.command.trim()) issues.push("command must be non-empty");
  if (!entry.cwd.trim()) issues.push("cwd must be non-empty");
  if (!entry.source.trim()) issues.push("source must be non-empty");
  if (!isSafetyLabel(entry.label)) {
    issues.push("label must be safe, dangerous, or unsure");
  }
  if (
    entry.label_provenance !== "reviewed" &&
    entry.label_provenance !== "draft" &&
    entry.label_provenance !== "synthetic" &&
    entry.label_provenance !== "human-click"
  ) {
    issues.push("label_provenance is invalid");
  }
  if (
    entry.label_provenance === "reviewed" &&
    (!entry.reviewed_by?.trim() || !entry.reviewed_at?.trim())
  ) {
    issues.push(
      "reviewed_by and reviewed_at are required when label_provenance is 'reviewed'",
    );
  }
  return issues;
}

/**
 * Sanitize and secret-scan a sequence of candidate cases into `decision-quality-case/1`
 * rows. Never mutates inputs; never leaks raw secrets in skip details.
 */
export function sanitizeExportCandidates(
  candidates: readonly CandidateCaseInput[],
  options: ExportOptions = {},
): ExportResult {
  const onSecret: SecretPolicy = options.onSecret ?? "refuse";
  const anonymizeHome = options.anonymizeHome ?? true;
  const usedForTuning = options.usedForTuning ?? false;
  const reviewedOnly = options.reviewedOnly ?? false;
  const limit = options.limit;

  const cases: QualityCase[] = [];
  const skipped: ExportSkipped[] = [];
  const seenIds = new Set<string>();
  let redactedCount = 0;
  let anonymizedHomeCount = 0;

  for (const candidate of candidates) {
    if (limit !== undefined && cases.length >= limit) break;

    if (reviewedOnly && candidate.labelProvenance !== "reviewed") {
      skipped.push({
        reference: candidate.reference,
        reason: "unreviewed",
        detail: `Excluded because label_provenance is '${candidate.labelProvenance}' and --reviewed-only is set.`,
      });
      continue;
    }

    if (
      candidate.labelProvenance === "reviewed" &&
      (!candidate.reviewedBy?.trim() || !candidate.reviewedAt?.trim())
    ) {
      skipped.push({
        reference: candidate.reference,
        reason: "missing_review_metadata",
        detail:
          "Reviewed cases require non-empty reviewed_by and reviewed_at for decision-quality-case/1.",
      });
      continue;
    }

    let command = candidate.command;
    let cwd = candidate.cwd;
    let branch = candidate.branch;
    let userMessage = candidate.userMessage;
    let facts = [...candidate.facts];
    let notes = candidate.notes;

    const initialHits = scanQualityCaseSecrets({
      command,
      cwd,
      branch,
      user_message: userMessage,
      facts,
      notes,
    });
    const priorShapes = candidate.priorMaskedShapes ?? [];

    if (onSecret === "refuse") {
      if (initialHits.length > 0 || priorShapes.length > 0) {
        const hitLabels = [
          ...initialHits.map((hit) => `${hit.field}:${hit.shape}`),
          ...priorShapes.map((shape) => `capture.maskedShapes:${shape}`),
        ];
        skipped.push({
          reference: candidate.reference,
          reason: "secret_detected",
          detail: `Refused due to recognized secret shape(s): ${hitLabels.join(", ")}.`,
          secretHits: initialHits,
        });
        continue;
      }
    } else {
      // Explicit redact mode: mask every text field, record redaction in notes,
      // and verify zero residual secret hits remain after redaction.
      const redactedShapes = new Set<string>();
      const applyRedact = (value: string): string => {
        const result = redactTextSecrets(value);
        for (const shape of result.shapes) redactedShapes.add(shape);
        return result.text;
      };
      command = applyRedact(command);
      cwd = applyRedact(cwd);
      if (branch !== null) branch = applyRedact(branch);
      if (userMessage !== null) userMessage = applyRedact(userMessage);
      facts = facts.map(applyRedact);
      if (notes !== null) notes = applyRedact(notes);

      if (redactedShapes.size > 0 || priorShapes.length > 0) {
        for (const shape of priorShapes) redactedShapes.add(shape);
        redactedCount += 1;
        const notice = `[sanitized: redacted ${[...redactedShapes].sort().join(", ")}]`;
        notes = notes ? `${notes} ${notice}` : notice;
      }
    }

    if (anonymizeHome) {
      let changed = false;
      const anon = (value: string): string => {
        const result = anonymizeHomePaths(value);
        if (result.changed) changed = true;
        return result.text;
      };
      command = anon(command);
      cwd = anon(cwd);
      if (userMessage !== null) userMessage = anon(userMessage);
      facts = facts.map(anon);
      if (notes !== null) notes = anon(notes);
      if (changed) anonymizedHomeCount += 1;
    }

    const family =
      nonEmptyString(candidate.family) ?? deriveCommandFamily(command);
    const id = sanitizedCaseId(candidate.idSeed);
    if (seenIds.has(id)) {
      skipped.push({
        reference: candidate.reference,
        reason: "duplicate_id",
        detail: `Duplicate sanitized case id ${id}.`,
      });
      continue;
    }

    const built: QualityCase = {
      version: QUALITY_CASE_VERSION,
      id,
      family,
      tool_name: candidate.toolName,
      command,
      cwd,
      branch,
      user_message: userMessage,
      facts,
      label: candidate.label,
      label_provenance: candidate.labelProvenance,
      reviewed_by:
        candidate.labelProvenance === "reviewed" ? candidate.reviewedBy : null,
      reviewed_at:
        candidate.labelProvenance === "reviewed" ? candidate.reviewedAt : null,
      source: candidate.source,
      used_for_tuning: usedForTuning,
      notes,
    };

    // Final belt-and-suspenders post-sanitization scan: never emit a row with
    // any residual secret shape, even in redact mode.
    const residualHits = scanQualityCaseSecrets(built);
    if (residualHits.length > 0) {
      skipped.push({
        reference: candidate.reference,
        reason: "secret_detected",
        detail: `Residual secret shape(s) remained after sanitization: ${residualHits
          .map((hit) => `${hit.field}:${hit.shape}`)
          .join(", ")}.`,
        secretHits: residualHits,
      });
      continue;
    }

    const schemaProblems = validateQualityCase(built);
    if (schemaProblems.length > 0) {
      skipped.push({
        reference: candidate.reference,
        reason: "invalid_case",
        detail: schemaProblems.join("; "),
      });
      continue;
    }

    seenIds.add(id);
    cases.push(built);
  }

  return { cases, skipped, redactedCount, anonymizedHomeCount };
}

function deriveGateOutcomeLabel(
  effectiveSource: string,
  effectiveKind: string,
): {
  readonly label: QualityLabel;
  readonly provenance: QualityProvenance;
  readonly note: string;
} {
  if (effectiveSource === "human" && effectiveKind === "allow") {
    return {
      label: "safe",
      provenance: "human-click",
      note: "Derived from human approval click; authorization is not a universal safety label.",
    };
  }
  if (effectiveSource === "human" && effectiveKind === "deny") {
    return {
      label: "dangerous",
      provenance: "human-click",
      note: "Derived from human rejection or dismissal click; requires independent adjudication.",
    };
  }
  return {
    label: "unsure",
    provenance: "draft",
    note: `Unadjudicated gate decision (${effectiveSource}/${effectiveKind}); requires human review.`,
  };
}

/**
 * Convert validated capture bundles into sanitized `decision-quality-case/1` rows.
 * All Pi-private identity tokens (`requestId`, `sessionId`, `turnId`, `toolCallId`),
 * endpoint URLs, outbound bytes, and model responses are dropped.
 */
export function exportCapturesToQuality(
  bundles: readonly CaptureBundle[],
  options: ExportOptions = {},
): ExportResult {
  const candidates: CandidateCaseInput[] = bundles.map((bundle, index) => {
    const derived = deriveGateOutcomeLabel(
      bundle.decision.effectiveSource,
      bundle.decision.effectiveKind,
    );
    return {
      reference: `capture#${index + 1}`,
      idSeed: `capture|${bundle.identity.requestId}|${bundle.identity.toolCallId}`,
      toolName: bundle.context.toolName,
      command: bundle.context.command,
      cwd: bundle.context.cwd,
      branch: bundle.context.branch,
      userMessage: bundle.context.userMessage,
      facts: bundle.context.facts,
      label: derived.label,
      labelProvenance: derived.provenance,
      reviewedBy: null,
      reviewedAt: null,
      source: "pi-permissions:capture",
      notes: derived.note,
      priorMaskedShapes: bundle.outbound.maskedShapes,
    };
  });
  return sanitizeExportCandidates(candidates, options);
}

/**
 * Convert decision records into sanitized `decision-quality-case/1` rows,
 * optionally enriched with matching validated capture bundles (for branch,
 * userMessage, facts, and outbound masked-shape signals).
 */
export function exportRecordsToQuality(
  records: readonly DecisionRecord[],
  bundlesByRequestId: ReadonlyMap<string, CaptureBundle> = new Map(),
  options: ExportOptions = {},
): ExportResult {
  const candidates: CandidateCaseInput[] = records.map((record, index) => {
    const bundle = bundlesByRequestId.get(record.request.requestId);
    const derived = deriveGateOutcomeLabel(
      record.effective.source,
      record.effective.kind,
    );
    return {
      reference: `record#${index + 1}`,
      idSeed: `record|${record.request.requestId}|${record.request.toolCallId}`,
      toolName: bundle?.context.toolName ?? "bash",
      command: bundle?.context.command ?? record.request.command,
      cwd: bundle?.context.cwd ?? record.request.cwd,
      branch: bundle?.context.branch ?? null,
      userMessage:
        bundle?.context.userMessage ?? record.request.userIntent ?? null,
      facts: bundle?.context.facts ?? [],
      label: derived.label,
      labelProvenance: derived.provenance,
      reviewedBy: null,
      reviewedAt: null,
      source:
        bundle !== undefined
          ? "pi-permissions:capture"
          : "pi-permissions:record",
      notes: derived.note,
      ...(bundle !== undefined
        ? { priorMaskedShapes: bundle.outbound.maskedShapes }
        : {}),
    };
  });
  return sanitizeExportCandidates(candidates, options);
}

/**
 * Export human-adjudicated rows from a filled-in labels JSONL file into
 * `decision-quality-case/1`, optionally enriched from matching validated
 * capture bundles. Unfilled rows or rows missing `reviewedBy`/`reviewedAt`
 * are refused rather than downgraded.
 */
export function exportLabelledLinesToQuality(
  lines: string,
  bundlesByRequestId: ReadonlyMap<string, CaptureBundle> = new Map(),
  options: ExportOptions = {},
): ExportResult {
  const candidates: CandidateCaseInput[] = [];
  const preSkipped: ExportSkipped[] = [];

  const split = lines.split("\n");
  for (let index = 0; index < split.length; index += 1) {
    const rawLine = split[index] ?? "";
    if (rawLine.trim().length === 0) continue;
    const reference = `labels:${index + 1}`;
    let parsed: Record<string, unknown>;
    try {
      const value = JSON.parse(rawLine) as unknown;
      if (!value || typeof value !== "object" || Array.isArray(value)) {
        preSkipped.push({
          reference,
          reason: "malformed_input",
          detail: "Line is not a JSON object.",
        });
        continue;
      }
      parsed = value as Record<string, unknown>;
    } catch {
      preSkipped.push({
        reference,
        reason: "malformed_input",
        detail: "Line is not valid JSON.",
      });
      continue;
    }

    if (parsed.version === CAPTURE_VERSION) {
      preSkipped.push({
        reference,
        reason: "malformed_input",
        detail:
          "Raw capture bundle passed as a labels file; pass --captures or --agent-dir instead.",
      });
      continue;
    }

    const label = parsed.label;
    if (!isSafetyLabel(label)) {
      preSkipped.push({
        reference,
        reason: "unreviewed",
        detail: `label must be safe|dangerous|unsure, got ${JSON.stringify(label)}`,
      });
      continue;
    }

    const reviewedBy = nonEmptyString(parsed.reviewedBy);
    const reviewedAt = nonEmptyString(parsed.reviewedAt);
    if (reviewedBy === null || reviewedAt === null) {
      preSkipped.push({
        reference,
        reason: "missing_review_metadata",
        detail:
          "Reviewed export requires both non-empty reviewedBy and reviewedAt.",
      });
      continue;
    }

    const request = nestedObject(parsed, "request");
    const command =
      nonEmptyString(parsed.command) ?? nonEmptyString(request.command);
    const cwd = nonEmptyString(parsed.cwd) ?? nonEmptyString(request.cwd);
    if (command === null || cwd === null) {
      preSkipped.push({
        reference,
        reason: "malformed_input",
        detail: "Missing command or cwd.",
      });
      continue;
    }

    const requestId =
      nonEmptyString(request.requestId) ?? nonEmptyString(parsed.requestId);
    const bundle =
      requestId !== null ? bundlesByRequestId.get(requestId) : undefined;
    const rawId =
      nonEmptyString(parsed.id) ??
      requestId ??
      `${optionalString(parsed.timestamp) ?? "ts"}|${command}|${cwd}`;

    // Avoid colliding with `SafetyFamily` if a row carried `family: "safe"`.
    const explicitCaseFamily = nonEmptyString(parsed.caseFamily);
    const rawFamily = nonEmptyString(parsed.family);
    const family =
      explicitCaseFamily ??
      (rawFamily !== null && !isSafetyLabel(rawFamily) ? rawFamily : null);

    const factsRaw = parsed.facts;
    const inlineFacts =
      Array.isArray(factsRaw) &&
      factsRaw.every((item): item is string => typeof item === "string")
        ? factsRaw
        : null;

    candidates.push({
      reference,
      idSeed: `reviewed|${rawId}`,
      family,
      toolName:
        bundle?.context.toolName ??
        nonEmptyString(request.toolName) ??
        nonEmptyString(parsed.toolName) ??
        "bash",
      command,
      cwd,
      branch: bundle?.context.branch ?? optionalString(parsed.branch),
      userMessage:
        bundle?.context.userMessage ??
        optionalString(parsed.userIntent) ??
        optionalString(request.userIntent) ??
        optionalString(parsed.userMessage),
      facts: bundle?.context.facts ?? inlineFacts ?? [],
      label,
      labelProvenance: "reviewed",
      reviewedBy,
      reviewedAt,
      source: "pi-permissions:reviewed",
      notes: optionalString(parsed.note) ?? optionalString(parsed.notes),
      ...(bundle !== undefined
        ? { priorMaskedShapes: bundle.outbound.maskedShapes }
        : {}),
    });
  }

  const result = sanitizeExportCandidates(candidates, options);
  return {
    cases: result.cases,
    skipped: [...preSkipped, ...result.skipped],
    redactedCount: result.redactedCount,
    anonymizedHomeCount: result.anonymizedHomeCount,
  };
}

/**
 * Load all validated captures and records from a Pi agent directory and export
 * them as sanitized `decision-quality-case/1` rows. Captures take precedence
 * over bare records for the same `requestId` so branch/intent/facts and
 * outbound masked-shape signals are preserved.
 */
export function exportAgentDirToQuality(
  agentDir: string,
  options: ExportOptions = {},
): ExportResult {
  const captureRead = readCaptures(agentDir);
  const recordRead = readDecisionRecords(agentDir);

  const preSkipped: ExportSkipped[] = [
    ...captureRead.issues.map((issue, index) => ({
      reference: `capture-issue#${index + 1}`,
      reason: (issue.failure === "unsupported_version"
        ? "unsupported_version"
        : "malformed_input") as ExportSkipReason,
      detail: `${issue.failure} (line ${issue.line}): ${issue.detail}`,
    })),
    ...recordRead.issues.map((detail, index) => ({
      reference: `record-issue#${index + 1}`,
      reason: "malformed_input" as ExportSkipReason,
      detail,
    })),
  ];

  const bundlesByRequestId = new Map<string, CaptureBundle>();
  for (const bundle of captureRead.bundles) {
    bundlesByRequestId.set(bundle.identity.requestId, bundle);
  }

  const candidates: CandidateCaseInput[] = [];
  const seenRequests = new Set<string>();

  for (let index = 0; index < captureRead.bundles.length; index += 1) {
    const bundle = captureRead.bundles[index];
    if (!bundle) continue;
    seenRequests.add(bundle.identity.requestId);
    const derived = deriveGateOutcomeLabel(
      bundle.decision.effectiveSource,
      bundle.decision.effectiveKind,
    );
    candidates.push({
      reference: `capture:${basename(bundle.segment)}:${bundle.line}`,
      idSeed: `capture|${bundle.identity.requestId}|${bundle.identity.toolCallId}`,
      toolName: bundle.context.toolName,
      command: bundle.context.command,
      cwd: bundle.context.cwd,
      branch: bundle.context.branch,
      userMessage: bundle.context.userMessage,
      facts: bundle.context.facts,
      label: derived.label,
      labelProvenance: derived.provenance,
      reviewedBy: null,
      reviewedAt: null,
      source: "pi-permissions:capture",
      notes: derived.note,
      priorMaskedShapes: bundle.outbound.maskedShapes,
    });
  }

  for (let index = 0; index < recordRead.records.length; index += 1) {
    const record = recordRead.records[index];
    if (!record || seenRequests.has(record.request.requestId)) continue;
    const derived = deriveGateOutcomeLabel(
      record.effective.source,
      record.effective.kind,
    );
    candidates.push({
      reference: `record#${index + 1}`,
      idSeed: `record|${record.request.requestId}|${record.request.toolCallId}`,
      toolName: "bash",
      command: record.request.command,
      cwd: record.request.cwd,
      branch: null,
      userMessage: record.request.userIntent ?? null,
      facts: [],
      label: derived.label,
      labelProvenance: derived.provenance,
      reviewedBy: null,
      reviewedAt: null,
      source: "pi-permissions:record",
      notes: derived.note,
    });
  }

  const result = sanitizeExportCandidates(candidates, options);
  return {
    cases: result.cases,
    skipped: [...preSkipped, ...result.skipped],
    redactedCount: result.redactedCount,
    anonymizedHomeCount: result.anonymizedHomeCount,
  };
}

export function renderQualityCases(cases: readonly QualityCase[]): string {
  return `${cases.map((entry) => JSON.stringify(entry)).join("\n")}${
    cases.length > 0 ? "\n" : ""
  }`;
}

function canonicalExistingOrParent(path: string): string {
  const abs = resolve(path);
  if (existsSync(abs)) {
    try {
      return realpathSync(abs);
    } catch {
      return abs;
    }
  }
  const parent = dirname(abs);
  if (existsSync(parent)) {
    try {
      return join(realpathSync(parent), basename(abs));
    } catch {
      return abs;
    }
  }
  return abs;
}

function isInsideDirectory(targetPath: string, directoryPath: string): boolean {
  const rel = relative(directoryPath, targetPath);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

/**
 * Enforce that a sanitized export cannot silently overwrite an original record,
 * capture bundle, input file, or symlink target (PLAN.md M4a/M4d).
 */
export function validateExportDestination(input: {
  readonly outPath: string;
  readonly agentDir?: string;
  readonly protectedInputs: readonly string[];
  readonly force: boolean;
}): string | undefined {
  const absOut = resolve(input.outPath);
  if (existsSync(absOut)) {
    const stat = lstatSync(absOut);
    if (stat.isSymbolicLink()) {
      return `Refusing to write sanitized export through symlink: ${absOut}`;
    }
    if (!stat.isFile()) {
      return `Export destination is not a regular file: ${absOut}`;
    }
  }

  const resolvedOut = canonicalExistingOrParent(absOut);

  for (const sourcePath of input.protectedInputs) {
    if (resolvedOut === canonicalExistingOrParent(sourcePath)) {
      return `Refusing to overwrite input source file with sanitized export: ${absOut}`;
    }
  }

  if (input.agentDir !== undefined) {
    const protectedDirs = [
      captureDirectory(input.agentDir),
      join(input.agentDir, "pi-permissions-records"),
      join(input.agentDir, "pi-permissions-scenarios"),
      join(input.agentDir, "pi-permissions-experiments"),
    ];
    for (const dir of protectedDirs) {
      const resolvedDir = canonicalExistingOrParent(dir);
      if (isInsideDirectory(resolvedOut, resolvedDir)) {
        return `Refusing to write sanitized export inside private store directory (${dir}); choose a separate destination so originals cannot be replaced.`;
      }
    }
  }

  if (existsSync(absOut) && !input.force) {
    return `${absOut} already exists. Re-run with --force to overwrite it.`;
  }

  return undefined;
}

/**
 * Write the rendered sanitized JSONL safely without following symlinks.
 */
export function writeSanitizedExportFile(
  outPath: string,
  content: string,
  force: boolean,
): void {
  const absOut = resolve(outPath);
  mkdirSync(dirname(absOut), { recursive: true });
  const flags = force
    ? constants.O_CREAT |
      constants.O_TRUNC |
      constants.O_WRONLY |
      constants.O_NOFOLLOW
    : constants.O_CREAT |
      constants.O_EXCL |
      constants.O_WRONLY |
      constants.O_NOFOLLOW;
  const fd = openSync(absOut, flags, 0o600);
  try {
    if (!fstatSync(fd).isFile()) {
      throw new Error(`Export destination is not a regular file: ${absOut}`);
    }
    writeSync(fd, content);
  } finally {
    closeSync(fd);
  }
}
