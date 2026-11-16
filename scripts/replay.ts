#!/usr/bin/env bun
/**
 * Explain a recorded decision, and reproduce its local computation offline.
 *
 * Three things are reported and never merged: what the operator saw at the time,
 * what the endpoint read, and what the recorded readings imply under the recorded
 * thresholds. The third is recomputed by `explainTarget`, without contacting
 * anything, and printed as a divergence when it disagrees with the recorded verdict.
 *
 * `--live` is the only path that touches a real endpoint, and it resends nothing
 * when the recorded decision has no bundle — there is no request to reproduce. It requires
 * `--acknowledge-live` as well, because a profile whose false-allow rate is
 * unknown is being asked again, for real, about a command the operator is only
 * trying to understand. Recorded evidence is raw and unredacted: reading it back
 * prints secrets that were masked on the way out, so nothing here writes anywhere.
 *
 * Usage:
 *   bun scripts/replay.ts                       newest decision
 *   bun scripts/replay.ts --request <id>        one decision, exactly
 *   bun scripts/replay.ts --all                 every decision on record
 *   bun scripts/replay.ts --request <id> --field outbound.payloadJson
 *   bun scripts/replay.ts --request <id> --live --acknowledge-live
 */

import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { visible } from "../src/ask.ts";

const shown = visible;

import {
  acknowledgeLiveReplay,
  explainableFields,
  explainTarget,
  fieldOf,
  findReplayTargets,
  planLiveReplay,
} from "../src/replay.ts";

function value(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  return index === -1 ? undefined : process.argv[index + 1];
}

const agentDir = value("--agent-dir") ?? getAgentDir();
const requestId = value("--request");
const field = value("--field");
const all = process.argv.includes("--all");
const live = process.argv.includes("--live");

const { targets, issues } = findReplayTargets({
  agentDir,
  ...(requestId === undefined ? {} : { requestId }),
  latest: requestId === undefined && !all,
});

for (const issue of issues) console.error(`note: ${issue}`);

if (targets.length === 0) {
  console.error(
    requestId === undefined
      ? `no recorded decisions under ${agentDir}`
      : `no recorded decision with request id ${requestId}`,
  );
  process.exit(1);
}

if (field !== undefined) {
  for (const target of targets) {
    if (target.bundle === undefined) {
      console.log(`${target.requestId}: no capture bundle`);
      continue;
    }
    const found = fieldOf(target.bundle, field);
    if (!found.found) {
      console.error(
        `unknown field ${shown(field)}; known fields: ${explainableFields.join(", ")}`,
      );
      process.exit(1);
    }
    // The value is printed raw and unredacted — that is the whole point of
    // --field, and reading it can reveal secrets that were masked outbound. It is
    // JSON-encoded, so terminal control characters cannot reach the terminal.
    console.log(
      `${target.requestId} ${shown(field)}: ${JSON.stringify(found.value)}`,
    );
  }
  process.exit(0);
}

let failed = false;

for (const target of targets) {
  console.log(explainTarget(target).join("\n"));
  if (live) {
    if (target.bundle === undefined) {
      console.error(
        "live replay refused: this decision has no capture bundle, so no recorded request exists to resend",
      );
      failed = true;
    } else {
      // Only the branch where the operator really passed the flag can build the
      // branded acknowledgement, so a parsed flag cannot assert a confirmation
      // nobody gave.
      const plan = process.argv.includes("--acknowledge-live")
        ? planLiveReplay(target.bundle, { ack: acknowledgeLiveReplay() })
        : planLiveReplay(target.bundle, {});
      if (!plan.allowed) {
        console.error(`live replay refused: ${plan.reason}`);
        failed = true;
      } else {
        const started = performance.now();
        // A transport failure is reported, not thrown: an operator replaying a
        // batch of decisions should see which one could not be re-asked, and a
        // stack trace would bury the explanation printed above it.
        try {
          const response = await fetch(plan.url, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: plan.payloadJson,
          });
          const text = await response.text();
          console.log(
            `live replay: HTTP ${response.status} after ${Math.round(performance.now() - started)} ms`,
          );
          console.log(`response: ${shown(text)}`);
          console.log(
            "this is a NEW endpoint reading; it did not come from the recorded decision and is not evidence about it",
          );
        } catch (error) {
          console.error(
            `live replay reached no endpoint: ${error instanceof Error ? error.message : String(error)}`,
          );
          failed = true;
        }
      }
    }
  } else if (target.bundle === undefined) {
    // explainTarget() prints the re-score when a bundle exists. Without one there
    // is nothing to recompute, and saying so is better than printing a verdict for
    // a computation whose inputs were never kept.
    console.log(
      "offline re-score unavailable: no capture bundle, so no readings and no recorded band exist to re-score",
    );
  }
  console.log("");
}

process.exit(failed ? 1 : 0);
