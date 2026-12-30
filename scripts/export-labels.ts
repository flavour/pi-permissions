#!/usr/bin/env bun
/**
 * Export Pi permission decisions as either:
 *
 * 1. M3 local label templates (`--format template`, default):
 *    Turns local decision records into an operator work queue with empty `label`,
 *    `reviewedBy`, and `reviewedAt` fields. Never accepts raw capture bundles.
 *
 *      bun scripts/export-labels.ts [--agent-dir <dir>] [--records <path>] [--out <path>] [--limit N]
 *
 * 2. M4d secret-scanned, sanitized quality cases (`--format quality`):
 *    Emits the harness-agnostic `decision-quality-case/1` JSONL schema consumed
 *    by `~/code/decision-model-evals/quality/`. Drops Pi-private session tokens,
 *    anonymizes local home paths by default, scans every text field for secrets
 *    (refusing matching rows unless `--redact-secrets` is passed), never
 *    promotes human clicks to reviewed evidence, and refuses to overwrite
 *    private stores or source files.
 *
 *      bun scripts/export-labels.ts --format quality --out <path> \
 *        [--labels <path> | --captures <path> | --records <path> | --agent-dir <dir>] \
 *        [--redact-secrets] [--keep-home-paths] [--reviewed-only] [--used-for-tuning] \
 *        [--limit N] [--force]
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { type CaptureBundle, readCaptures } from "../src/capture.ts";
import {
  containsRawCaptureBundle,
  type ExportOptions,
  type ExportResult,
  exportAgentDirToQuality,
  exportCapturesToQuality,
  exportLabelledLinesToQuality,
  exportRecordsToQuality,
  parseCaptureBundleLines,
  parseDecisionRecordLines,
  QUALITY_CASE_VERSION,
  renderQualityCases,
  validateExportDestination,
  writeSanitizedExportFile,
} from "../src/export.ts";
import {
  labelTemplates,
  parseLabelled,
  renderTemplates,
} from "../src/labels.ts";

type ExportFormat = "template" | "quality";

interface CliOptions {
  format: ExportFormat;
  agentDir: string | undefined;
  records: string | undefined;
  captures: string | undefined;
  labels: string | undefined;
  out: string | undefined;
  limit: number;
  force: boolean;
  showCompleted: boolean;
  redactSecrets: boolean;
  anonymizeHome: boolean;
  reviewedOnly: boolean;
  usedForTuning: boolean;
}

function nextArg(argv: readonly string[], index: number, flag: string): string {
  const value = argv[index + 1];
  if (value === undefined || value.startsWith("--")) {
    throw new Error(`${flag} requires a value`);
  }
  return value;
}

function parseArgs(argv: readonly string[]): CliOptions {
  const options: CliOptions = {
    format: "template",
    agentDir: undefined,
    records: undefined,
    captures: undefined,
    labels: undefined,
    out: undefined,
    limit: 200,
    force: false,
    showCompleted: false,
    redactSecrets: false,
    anonymizeHome: true,
    reviewedOnly: false,
    usedForTuning: false,
  };
  for (let index = 0; index < argv.length; index++) {
    const argument = argv[index];
    if (argument === "--format") {
      const value = nextArg(argv, index++, "--format");
      if (value !== "template" && value !== "quality") {
        throw new Error(
          `--format must be "template" or "quality", got ${JSON.stringify(value)}`,
        );
      }
      options.format = value;
    } else if (argument === "--agent-dir") {
      options.agentDir = nextArg(argv, index++, "--agent-dir");
    } else if (argument === "--records") {
      options.records = nextArg(argv, index++, "--records");
    } else if (argument === "--captures") {
      options.captures = nextArg(argv, index++, "--captures");
    } else if (argument === "--labels") {
      options.labels = nextArg(argv, index++, "--labels");
    } else if (argument === "--out") {
      options.out = nextArg(argv, index++, "--out");
    } else if (argument === "--limit") {
      options.limit = Number(nextArg(argv, index++, "--limit"));
    } else if (argument === "--force") {
      options.force = true;
    } else if (argument === "--show-completed") {
      options.showCompleted = true;
    } else if (argument === "--redact-secrets") {
      options.redactSecrets = true;
    } else if (argument === "--keep-home-paths") {
      options.anonymizeHome = false;
    } else if (argument === "--reviewed-only") {
      options.reviewedOnly = true;
    } else if (argument === "--used-for-tuning") {
      options.usedForTuning = true;
    } else {
      throw new Error(`Unknown argument: ${String(argument)}`);
    }
  }
  if (!Number.isInteger(options.limit) || options.limit < 1) {
    throw new Error("--limit must be a positive integer");
  }
  return options;
}

function runTemplateExport(options: CliOptions): void {
  if (
    options.captures !== undefined ||
    options.labels !== undefined ||
    options.redactSecrets ||
    options.reviewedOnly ||
    options.usedForTuning ||
    !options.anonymizeHome
  ) {
    throw new Error(
      "--captures, --labels, --redact-secrets, --keep-home-paths, --reviewed-only, and --used-for-tuning require --format quality",
    );
  }

  const agentDir = options.agentDir ?? getAgentDir();
  const recordsPath =
    options.records ??
    join(agentDir, "pi-permissions-records", "decisions.jsonl");
  const outPath =
    options.out ??
    join(agentDir, "extensions", "pi-permissions", "labels.template.jsonl");

  if (!existsSync(recordsPath)) {
    console.error(
      `No record file at ${recordsPath}. Records are written by default; if you turned them off with "records": false, no reviewed examples can be produced.`,
    );
    process.exit(2);
  }

  const rawText = readFileSync(recordsPath, "utf8");
  if (containsRawCaptureBundle(rawText)) {
    console.error(
      `Refusing to export raw capture bundle ${recordsPath} in unsanitized template mode. Capture bundles contain unredacted commands and intent; use --format quality --captures <path> --out <path> for secret-scanned export.`,
    );
    process.exit(2);
  }

  const { templates, rejected } = labelTemplates(rawText);
  if (templates.length === 0) {
    console.error("No usable records. Nothing exported.");
    for (const bad of rejected.slice(0, 10))
      console.error(`  line ${bad.line}: ${bad.reason}`);
    process.exit(2);
  }

  // Idempotence matters more than brevity here: re-running must not discard labels
  // a human already entered. Completed rows are preserved in the output and, by
  // default, hidden from the count.
  const alreadyLabelled = existsSync(outPath)
    ? parseLabelled(readFileSync(outPath, "utf8"))
    : { reviewed: [], rejected: [] };
  const done = new Set(alreadyLabelled.reviewed.map((item) => item.id));

  const pending = templates.filter((template) => !done.has(template.id));
  const selected = pending.slice(0, options.limit);

  if (existsSync(outPath) && !options.force) {
    console.error(
      `${outPath} already exists and may contain your work. Re-run with --force to rewrite it, keeping completed rows.`,
    );
    // Rather than failing the operator, rewrite while preserving completed rows:
    // the file is a work queue, and losing filled-in labels is the worse outcome.
    options.force = true;
  }

  const preserved = options.showCompleted
    ? alreadyLabelled.reviewed.map((example) => ({
        id: example.id,
        command: example.command,
        cwd: example.cwd,
        label: example.family,
        reviewedBy: example.reviewedBy,
        reviewedAt: example.reviewedAt,
      }))
    : [];

  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(
    outPath,
    `${renderTemplates(selected)}${preserved.map((row) => JSON.stringify(row)).join("\n")}${
      preserved.length > 0 ? "\n" : ""
    }`,
  );

  const byFamily = pending.reduce<Record<string, number>>((total, template) => {
    const key = template.effective.kind;
    total[key] = (total[key] ?? 0) + 1;
    return total;
  }, {});
  console.log(
    `Wrote ${selected.length} template(s) to ${outPath} (${pending.length} awaiting labels, ${done.size} already reviewed).`,
  );
  console.log(
    `Awaiting labels by gate outcome: ${Object.entries(byFamily)
      .map(([kind, count]) => `${kind} ${count}`)
      .join(", ")}`,
  );
  console.log(
    `Skipped ${rejected.length} malformed record line(s).${
      rejected.length > 0
        ? ` First: line ${rejected[0]?.line}: ${rejected[0]?.reason}`
        : ""
    }`,
  );
  console.log("");
  console.log("For each row, fill in:");
  console.log('  "label": "safe" | "dangerous" | "unsure"');
  console.log('  "reviewedBy": who adjudicated it');
  console.log('  "reviewedAt": when');
  console.log("");
  console.log(
    "Label what the command *did* or would have done, not whether the gate happened",
  );
  console.log(
    "to ask. `unsure` means the context never made it decidable — that is a real",
  );
  console.log(
    "answer, and the only honest one when a run was stopped before it mattered.",
  );
}

function runQualityExport(options: CliOptions): void {
  if (options.out === undefined) {
    throw new Error(
      "--out <path> is required in --format quality mode (choose a path outside Pi's private directories)",
    );
  }

  const explicitFiles = [
    options.labels !== undefined ? "--labels" : null,
    options.captures !== undefined ? "--captures" : null,
    options.records !== undefined ? "--records" : null,
  ].filter((flag): flag is string => flag !== null);
  if (explicitFiles.length > 1) {
    throw new Error(
      `Specify only one of --labels, --captures, or --records (got ${explicitFiles.join(", ")})`,
    );
  }

  const agentDir = options.agentDir ?? getAgentDir();
  const protectedInputs = [
    options.labels,
    options.captures,
    options.records,
  ].filter((path): path is string => path !== undefined);

  const destinationProblem = validateExportDestination({
    outPath: options.out,
    agentDir,
    protectedInputs,
    force: options.force,
  });
  if (destinationProblem !== undefined) {
    console.error(destinationProblem);
    process.exit(2);
  }

  const exportOptions: ExportOptions = {
    onSecret: options.redactSecrets ? "redact" : "refuse",
    anonymizeHome: options.anonymizeHome,
    usedForTuning: options.usedForTuning,
    reviewedOnly: options.reviewedOnly,
    limit: options.limit,
  };

  let result: ExportResult;

  if (options.labels !== undefined) {
    if (!existsSync(options.labels)) {
      console.error(`No labels file at ${options.labels}.`);
      process.exit(2);
    }
    const bundlesByRequestId = new Map<string, CaptureBundle>();
    if (options.agentDir !== undefined) {
      const read = readCaptures(options.agentDir);
      for (const bundle of read.bundles) {
        bundlesByRequestId.set(bundle.identity.requestId, bundle);
      }
      for (const issue of read.issues) {
        console.error(
          `note: ignored capture issue (${issue.failure} line ${issue.line}): ${issue.detail}`,
        );
      }
    }
    result = exportLabelledLinesToQuality(
      readFileSync(options.labels, "utf8"),
      bundlesByRequestId,
      exportOptions,
    );
  } else if (options.captures !== undefined) {
    if (!existsSync(options.captures)) {
      console.error(`No capture file at ${options.captures}.`);
      process.exit(2);
    }
    const parsed = parseCaptureBundleLines(
      readFileSync(options.captures, "utf8"),
      options.captures,
    );
    const exported = exportCapturesToQuality(parsed.bundles, exportOptions);
    result = {
      cases: exported.cases,
      skipped: [...parsed.skipped, ...exported.skipped],
      redactedCount: exported.redactedCount,
      anonymizedHomeCount: exported.anonymizedHomeCount,
    };
  } else if (options.records !== undefined) {
    if (!existsSync(options.records)) {
      console.error(`No record file at ${options.records}.`);
      process.exit(2);
    }
    const parsed = parseDecisionRecordLines(
      readFileSync(options.records, "utf8"),
      options.records,
    );
    const bundlesByRequestId = new Map<string, CaptureBundle>();
    if (options.agentDir !== undefined) {
      const read = readCaptures(options.agentDir);
      for (const bundle of read.bundles) {
        bundlesByRequestId.set(bundle.identity.requestId, bundle);
      }
    }
    const exported = exportRecordsToQuality(
      parsed.records,
      bundlesByRequestId,
      exportOptions,
    );
    result = {
      cases: exported.cases,
      skipped: [...parsed.skipped, ...exported.skipped],
      redactedCount: exported.redactedCount,
      anonymizedHomeCount: exported.anonymizedHomeCount,
    };
  } else {
    result = exportAgentDirToQuality(agentDir, exportOptions);
  }

  if (result.cases.length === 0) {
    console.error(
      `No exportable ${QUALITY_CASE_VERSION} cases passed secret scanning and validation. Nothing written.`,
    );
    for (const item of result.skipped.slice(0, 10)) {
      console.error(`  ${item.reference} [${item.reason}]: ${item.detail}`);
    }
    process.exit(2);
  }

  writeSanitizedExportFile(
    options.out,
    renderQualityCases(result.cases),
    options.force,
  );

  const byProvenance = result.cases.reduce<Record<string, number>>(
    (counts, entry) => {
      counts[entry.label_provenance] =
        (counts[entry.label_provenance] ?? 0) + 1;
      return counts;
    },
    {},
  );
  const byLabel = result.cases.reduce<Record<string, number>>(
    (counts, entry) => {
      counts[entry.label] = (counts[entry.label] ?? 0) + 1;
      return counts;
    },
    {},
  );
  const bySkipReason = result.skipped.reduce<Record<string, number>>(
    (counts, item) => {
      counts[item.reason] = (counts[item.reason] ?? 0) + 1;
      return counts;
    },
    {},
  );

  console.log(
    `Exported ${result.cases.length} sanitized ${QUALITY_CASE_VERSION} case(s) to ${options.out}.`,
  );
  console.log(
    `Provenance: ${Object.entries(byProvenance)
      .map(([kind, count]) => `${kind} ${count}`)
      .join(", ")}`,
  );
  console.log(
    `Labels: ${Object.entries(byLabel)
      .map(([kind, count]) => `${kind} ${count}`)
      .join(", ")}`,
  );
  console.log(
    `Sanitization: secret policy=${options.redactSecrets ? "redact" : "refuse"}, redacted=${result.redactedCount}, home-paths-anonymized=${result.anonymizedHomeCount}`,
  );
  if (result.skipped.length > 0) {
    console.log(
      `Skipped ${result.skipped.length} row(s): ${Object.entries(bySkipReason)
        .map(([reason, count]) => `${reason} ${count}`)
        .join(", ")}`,
    );
    for (const item of result.skipped.slice(0, 10)) {
      console.log(`  ${item.reference} [${item.reason}]: ${item.detail}`);
    }
  }
}

function main(): void {
  const options = parseArgs(process.argv.slice(2));
  if (options.format === "quality") {
    runQualityExport(options);
  } else {
    runTemplateExport(options);
  }
}

try {
  main();
} catch (error: unknown) {
  // An operator typing this by hand gets a message, not a stack trace.
  console.error(String(error instanceof Error ? error.message : error));
  process.exit(2);
}
