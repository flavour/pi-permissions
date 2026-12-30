#!/usr/bin/env bun
/**
 * Run offline or explicitly consented live scenario experiments, persist immutable
 * manifests, replay offline verdicts, and detect run-to-run drift (M4c).
 *
 * Offline is the default and contacts nothing. Live endpoint access requires
 * `--live --base-url <url> --acknowledge-live`; without `--acknowledge-live`, the
 * exact preview of what private context would be sent is printed and nothing crosses
 * the wire. Credentials are read only from `MODEL_API_KEY` (never from URLs or
 * flags) and are never persisted in manifests.
 *
 * Usage:
 *   bun scripts/experiment.ts --list [--agent-dir <dir>]
 *   bun scripts/experiment.ts --show <run-id> [--agent-dir <dir>]
 *   bun scripts/experiment.ts --replay <run-id> [--agent-dir <dir>]
 *   bun scripts/experiment.ts --compare <left-run-id> <right-run-id> [--agent-dir <dir>]
 *   bun scripts/experiment.ts --request <request-id> --scenario <id> [--scenario <id> ...]
 *                             [--write] [--agent-dir <dir>]
 *   bun scripts/experiment.ts --request <request-id> --scenario <id> ...
 *                             --live --base-url <url> [--timeout-ms <ms>] [--concurrency <n>]
 *                             [--write] --acknowledge-live [--agent-dir <dir>]
 */

import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { visible } from "../src/ask.ts";
import { DEFAULT_MODEL_TIMEOUT_MS } from "../src/config.ts";
import {
  acknowledgeLiveExperiment,
  compareManifests,
  findManifest,
  formatManifest,
  formatManifestComparison,
  type LiveConsent,
  planExperiment,
  planLiveExperiment,
  readManifests,
  replayManifest,
  runExperiment,
  writeManifest,
} from "../src/experiment.ts";

const argv = process.argv.slice(2);

function flagValue(name: string): string | undefined {
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === name) return argv[index + 1];
    if (arg?.startsWith(`${name}=`)) return arg.slice(name.length + 1);
  }
  return undefined;
}

function flagValues(name: string): readonly string[] {
  const out: string[] = [];
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === name) {
      const next = argv[index + 1];
      if (next !== undefined) out.push(next);
      index += 1;
      continue;
    }
    if (arg?.startsWith(`${name}=`)) out.push(arg.slice(name.length + 1));
  }
  return out;
}

function hasFlag(name: string): boolean {
  return argv.includes(name);
}

function compareTargets(): readonly [string, string] | undefined {
  const index = argv.indexOf("--compare");
  if (index === -1) return undefined;
  const left = argv[index + 1];
  const right = argv[index + 2];
  if (!left || !right || left.startsWith("--") || right.startsWith("--"))
    return undefined;
  return [left, right];
}

function resolveUniqueManifest(
  agentDir: string,
  runId: string,
): ReturnType<typeof findManifest>["manifest"] {
  const found = findManifest(agentDir, runId);
  for (const issue of found.read.issues)
    console.error(`note: ${issue.failure}: ${visible(issue.detail)}`);
  if (found.manifest !== undefined) return found.manifest;
  const matches = found.read.manifests.filter((m) => m.runId.startsWith(runId));
  if (matches.length > 1)
    console.error(
      `ambiguous manifest prefix ${visible(runId)}: matches ${matches.map((m) => m.runId.slice(0, 12)).join(", ")}`,
    );
  else console.error(`no stored manifest matches ${visible(runId)}`);
  return undefined;
}

const agentDir = flagValue("--agent-dir") ?? getAgentDir();

if (hasFlag("--list")) {
  const read = readManifests(agentDir);
  for (const issue of read.issues)
    console.error(`note: ${issue.failure}: ${visible(issue.detail)}`);
  if (read.manifests.length === 0) {
    console.log(`no experiment manifests under ${visible(agentDir)}`);
    process.exit(0);
  }
  for (const manifest of read.manifests) {
    const mode = manifest.endpoint.baseUrl === null ? "offline" : "live";
    console.log(
      `${manifest.runId.slice(0, 12)}  ${manifest.createdAt}  ${mode.padEnd(7)}  request=${manifest.base.requestId}  variants=${manifest.variants.length}`,
    );
  }
  process.exit(0);
}

const showId = flagValue("--show");
if (showId !== undefined) {
  const manifest = resolveUniqueManifest(agentDir, showId);
  if (manifest === undefined) process.exit(1);
  console.log(formatManifest(manifest).join("\n"));
  process.exit(0);
}

const replayId = flagValue("--replay");
if (replayId !== undefined) {
  const manifest = resolveUniqueManifest(agentDir, replayId);
  if (manifest === undefined) process.exit(1);
  const replay = replayManifest(agentDir, manifest);
  console.log(replay.lines.join("\n"));
  process.exit(0);
}

if (hasFlag("--compare")) {
  const pair = compareTargets();
  if (pair === undefined) {
    console.error(
      "usage: bun scripts/experiment.ts --compare <left-run-id> <right-run-id>",
    );
    process.exit(2);
  }
  const left = resolveUniqueManifest(agentDir, pair[0]);
  const right = resolveUniqueManifest(agentDir, pair[1]);
  if (left === undefined || right === undefined) process.exit(1);
  const comparison = compareManifests(left, right);
  console.log(formatManifestComparison(comparison).join("\n"));
  process.exit(0);
}

const requestId = flagValue("--request");
const scenarioIds = flagValues("--scenario");
if (requestId === undefined || scenarioIds.length === 0) {
  console.error(
    "Specify --list, --show <run-id>, --replay <run-id>, --compare <left> <right>, or run with --request <id> --scenario <id>.",
  );
  process.exit(2);
}

const planned = planExperiment({ agentDir, requestId, scenarioIds });
if (!planned.ok) {
  console.error(
    `experiment refused (${planned.failure}): ${visible(planned.detail)}`,
  );
  process.exit(1);
}

const isLive = hasFlag("--live");
let liveConfig: Parameters<typeof runExperiment>[0]["live"];

if (isLive) {
  const baseUrl = flagValue("--base-url");
  if (baseUrl === undefined || baseUrl === "") {
    console.error(
      "live experiment refused: --base-url <url> is required with --live.",
    );
    process.exit(2);
  }
  const rawTimeout = flagValue("--timeout-ms");
  const timeoutMs =
    rawTimeout === undefined ? DEFAULT_MODEL_TIMEOUT_MS : Number(rawTimeout);
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 120_000) {
    console.error(
      "live experiment refused: --timeout-ms must be an integer between 1 and 120000.",
    );
    process.exit(2);
  }
  const rawConcurrency = flagValue("--concurrency");
  const concurrency = rawConcurrency === undefined ? 1 : Number(rawConcurrency);
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 4) {
    console.error(
      "live experiment refused: --concurrency must be an integer between 1 and 4.",
    );
    process.exit(2);
  }

  // Only the real CLI flag may mint the branded acknowledgement.
  const ack = hasFlag("--acknowledge-live")
    ? acknowledgeLiveExperiment()
    : undefined;
  const consents: LiveConsent[] = [];

  for (const variant of planned.value.variants) {
    const decision = planLiveExperiment(variant, {
      baseUrl,
      timeoutMs,
      ...(ack === undefined ? {} : { ack }),
    });
    if (!decision.allowed) {
      if (decision.plan !== undefined) {
        console.log(decision.plan.lines.join("\n"));
        console.log("");
      }
      console.error(`live experiment refused: ${visible(decision.reason)}`);
      process.exit(1);
    }
    consents.push(decision.consent);
  }

  liveConfig = {
    baseUrl,
    timeoutMs,
    concurrency,
    consents,
    apiKey: process.env.MODEL_API_KEY,
  };
}

const manifest = await runExperiment({
  plan: planned.value,
  ...(liveConfig === undefined ? {} : { live: liveConfig }),
});

console.log(formatManifest(manifest).join("\n"));

if (hasFlag("--write")) {
  const written = writeManifest(agentDir, manifest);
  if (!written.ok) {
    console.error(
      `could not persist manifest (${written.failure}): ${visible(written.detail)}`,
    );
    process.exit(1);
  }
  console.log(`\nstored manifest: ${visible(written.path)}`);
}

process.exit(0);
