#!/usr/bin/env bun
/**
 * Derive, inspect, list, and diff explicit scenario variants (M4c).
 *
 * Scenarios are immutable, content-addressed private artifacts stored under
 * `<agentDir>/pi-permissions-scenarios/`. They never modify production
 * configuration, never overwrite recorded capture bundles, never contact a
 * model endpoint, and never execute candidate commands.
 *
 * Usage:
 *   bun scripts/scenario.ts --list [--agent-dir <dir>]
 *   bun scripts/scenario.ts --show <scenario-id> [--agent-dir <dir>]
 *   bun scripts/scenario.ts --diff <left-id> <right-id> [--agent-dir <dir>]
 *   bun scripts/scenario.ts --request <request-id> --experiment <file.json> [--agent-dir <dir>]
 *   bun scripts/scenario.ts --from-scenario <id> --experiment <file.json> [--agent-dir <dir>]
 *   bun scripts/scenario.ts --request <request-id> --profile <id> [--cwd <dir>] [--intent <text>]
 *                           [--fact <text> ...] [--max-payload-tokens <n>] [--floors gate|measurement]
 *                           [--note <text>] [--agent-dir <dir>]
 */

import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { visible } from "../src/ask.ts";
import { findCapture } from "../src/capture.ts";
import {
  deriveScenario,
  describeScenario,
  diffScenarios,
  type ExperimentRead,
  findScenario,
  parseExperimentConfig,
  readExperimentConfig,
  readScenarios,
  scenariosMatching,
  writeScenario,
} from "../src/scenario.ts";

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

function diffTargets(): readonly [string, string] | undefined {
  const index = argv.indexOf("--diff");
  if (index === -1) return undefined;
  const left = argv[index + 1];
  const right = argv[index + 2];
  if (!left || !right || left.startsWith("--") || right.startsWith("--"))
    return undefined;
  return [left, right];
}

function resolveUniqueScenario(
  agentDir: string,
  id: string,
): ReturnType<typeof findScenario>["scenario"] {
  const found = findScenario(agentDir, id);
  for (const issue of found.read.issues)
    console.error(`note: ${issue.failure}: ${visible(issue.detail)}`);
  if (found.scenario !== undefined) return found.scenario;
  const matches = scenariosMatching(found.read, id);
  if (matches.length > 1)
    console.error(
      `ambiguous scenario prefix ${visible(id)}: matches ${matches.map((m) => m.scenarioId.slice(0, 12)).join(", ")}`,
    );
  else console.error(`no stored scenario matches ${visible(id)}`);
  return undefined;
}

const agentDir = flagValue("--agent-dir") ?? getAgentDir();

if (hasFlag("--list")) {
  const read = readScenarios(agentDir);
  for (const issue of read.issues)
    console.error(`note: ${issue.failure}: ${visible(issue.detail)}`);
  if (read.scenarios.length === 0) {
    console.log(`no derived scenarios under ${visible(agentDir)}`);
    process.exit(0);
  }
  for (const scenario of read.scenarios) {
    const summary = scenario.overrides
      .map((o) => `${o.field}→${o.after}`)
      .join(", ");
    console.log(
      `${scenario.scenarioId.slice(0, 12)}  ${scenario.contract.profileId.padEnd(24)}  request=${scenario.base.requestId ?? "(none)"}  ${visible(summary)}`,
    );
  }
  process.exit(0);
}

const showId = flagValue("--show");
if (showId !== undefined) {
  const scenario = resolveUniqueScenario(agentDir, showId);
  if (scenario === undefined) process.exit(1);
  for (const line of describeScenario(scenario)) console.log(visible(line));
  process.exit(0);
}

if (hasFlag("--diff")) {
  const pair = diffTargets();
  if (pair === undefined) {
    console.error("usage: bun scripts/scenario.ts --diff <left-id> <right-id>");
    process.exit(2);
  }
  const left = resolveUniqueScenario(agentDir, pair[0]);
  const right = resolveUniqueScenario(agentDir, pair[1]);
  if (left === undefined || right === undefined) process.exit(1);
  const diff = diffScenarios(left, right);
  for (const line of diff.lines) console.log(visible(line));
  console.log(
    `same input: ${diff.sameInput ? "yes" : "no"} · same contract: ${diff.sameContract ? "yes" : "no"}`,
  );
  process.exit(0);
}

const requestId = flagValue("--request");
const fromScenarioId = flagValue("--from-scenario");
if (
  (requestId === undefined && fromScenarioId === undefined) ||
  (requestId !== undefined && fromScenarioId !== undefined)
) {
  console.error(
    "Specify one action: --list, --show <id>, --diff <left> <right>, or derive with --request <id> / --from-scenario <id>.",
  );
  process.exit(2);
}

const experimentFile = flagValue("--experiment");
const inlineProfile = flagValue("--profile");
const inlineCwd = flagValue("--cwd");
const inlineIntent = flagValue("--intent");
const inlineFacts = flagValues("--fact");
const inlineBudget = flagValue("--max-payload-tokens");
const inlineFloors = flagValue("--floors");
const inlineNote = flagValue("--note");
const hasInline =
  inlineProfile !== undefined ||
  inlineCwd !== undefined ||
  inlineIntent !== undefined ||
  inlineFacts.length > 0 ||
  inlineBudget !== undefined ||
  inlineFloors !== undefined ||
  inlineNote !== undefined;

if (experimentFile !== undefined && hasInline) {
  console.error(
    "Pass either --experiment <file.json> or inline override flags, not both.",
  );
  process.exit(2);
}

let parsedExperiment: ExperimentRead;
if (experimentFile !== undefined) {
  parsedExperiment = readExperimentConfig(experimentFile);
} else {
  const raw: Record<string, unknown> = {};
  if (inlineProfile !== undefined) raw.profile = inlineProfile;
  if (inlineCwd !== undefined) raw.cwd = inlineCwd;
  if (inlineIntent !== undefined) raw.intent = inlineIntent;
  if (inlineFacts.length > 0) raw.facts = inlineFacts;
  if (inlineBudget !== undefined) {
    const num = Number(inlineBudget);
    raw.maxPayloadTokens = Number.isNaN(num) ? inlineBudget : num;
  }
  if (inlineFloors !== undefined) raw.floors = inlineFloors;
  if (inlineNote !== undefined) raw.note = inlineNote;
  parsedExperiment = parseExperimentConfig(raw);
}

if (!parsedExperiment.ok) {
  console.error(
    `experiment refused (${parsedExperiment.failure}): ${visible(parsedExperiment.detail)}`,
  );
  process.exit(1);
}

let base:
  | {
      readonly kind: "capture";
      readonly bundle: NonNullable<ReturnType<typeof findCapture>["bundle"]>;
    }
  | {
      readonly kind: "scenario";
      readonly scenario: NonNullable<
        ReturnType<typeof findScenario>["scenario"]
      >;
    };

if (requestId !== undefined) {
  const found = findCapture(agentDir, requestId);
  for (const issue of found.read.issues)
    console.error(`note: ${issue.failure}: ${visible(issue.detail)}`);
  if (found.bundle === undefined) {
    console.error(
      `no capture bundle found for request ${visible(requestId)} under ${visible(agentDir)}`,
    );
    process.exit(1);
  }
  base = { kind: "capture", bundle: found.bundle };
} else {
  const parent = resolveUniqueScenario(agentDir, fromScenarioId as string);
  if (parent === undefined) process.exit(1);
  base = { kind: "scenario", scenario: parent };
}

const derived = deriveScenario({
  base,
  experiment: parsedExperiment.experiment,
  now: () => Date.now(),
});
if (!derived.ok) {
  console.error(
    `scenario refused (${derived.failure}): ${visible(derived.detail)}`,
  );
  process.exit(1);
}

const written = writeScenario({ agentDir, scenario: derived.scenario });
if (!written.ok) {
  if (written.identical) {
    for (const line of describeScenario(derived.scenario))
      console.log(visible(line));
    console.log(`stored: ${visible(written.path)} (identical, unchanged)`);
    process.exit(0);
  }
  console.error(
    `could not store scenario (${written.failure}): ${visible(written.detail)}`,
  );
  process.exit(1);
}

for (const line of describeScenario(derived.scenario))
  console.log(visible(line));
console.log(`stored: ${visible(written.path)}`);
process.exit(0);
