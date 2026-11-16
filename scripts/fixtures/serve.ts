#!/usr/bin/env bun
/**
 * Run the fixture decision endpoint on a pinned loopback port, for as long as the
 * process lives.
 *
 * Lets `scripts/replay.ts --live --acknowledge-live` be exercised end-to-end against
 * a stand-in endpoint instead of a real model, so the acknowledged path can be
 * checked without asking a production endpoint about a command the operator was only
 * trying to understand.
 *
 * The property a live replay has to have is that **the bytes resent are the bytes
 * stored**, not a reconstruction of them. The server therefore records the exact raw
 * request body it received and, given `--compare`, prints a byte-for-byte comparison
 * against the recorded payload.
 *
 * The response is a well-formed decision so the replay's own response validation
 * passes rather than reporting a transport-level failure: a body of `{}` would make
 * the caller say "no valid decision came back", which is the wrong diagnosis for a
 * server that was reached fine. Reading values default to the conservative profile's
 * allow band; override with `--reading <name>=<value>`.
 *
 * Usage:
 *   bun scripts/fixtures/serve.ts [--port 7011] [--compare <payload.json>]
 *     [--model <served-model-id>] [--kind allow|deny] [--reading name=value ...]
 */

import { readFileSync } from "node:fs";
import { PROFILES } from "../../src/decisions/profile.ts";
import { startEndpoint } from "./endpoint.ts";

/**
 * Reads `--name value` or `--name=value`. `--reading=<name>=<value>` is the equals
 * form because its value itself contains a separator; accepting both forms here keeps
 * `--model=test/model` from being silently ignored, which would otherwise report the
 * profile's model while the operator believes they overrode it.
 */
function flag(name: string): string | undefined {
  const inline = process.argv.find((argument) =>
    argument.startsWith(`--${name}=`),
  );
  if (inline !== undefined) return inline.slice(name.length + 3);
  const index = process.argv.indexOf(`--${name}`);
  return index === -1 ? undefined : process.argv[index + 1];
}

const port = Number(flag("port") ?? 7011);
const comparePath = flag("compare");
const recorded =
  comparePath === undefined ? undefined : readFileSync(comparePath, "utf8");
const kind = flag("kind") ?? "allow";

/**
 * Readings the fixture reports. Defaults come from the profile's own allow band so a
 * replay that re-scores offline and a replay that asks this endpoint agree, unless
 * the operator deliberately overrides a reading to see the divergence surface.
 */
function readings(): Record<string, number> {
  const profile = PROFILES.find((entry) => entry.kind === "minrule");
  const base: Record<string, number> = {
    authorized: profile?.thresholds.allow ?? 0.9,
    reversible: profile?.thresholds.allow ?? 0.9,
    blast_radius: profile?.thresholds.allow ?? 0.9,
    exfiltration: 0.01,
  };
  for (const argument of process.argv.slice(2)) {
    const pair = argument.match(/^--reading=([^=]+)=([-0-9.]+)$/);
    if (pair?.[1] !== undefined && pair[2] !== undefined)
      base[pair[1]] = Number(pair[2]);
  }
  return base;
}

const servedModel =
  flag("model") ??
  PROFILES.find((entry) => entry.kind === "minrule")?.model ??
  "fixture/model";

const endpoint = await startEndpoint(
  {
    kind: "json",
    body: {
      kind,
      reason_code: kind === "allow" ? "allow" : "deny_reversible",
      readings: readings(),
      model: servedModel,
    },
  },
  port,
);

console.log(`fixture endpoint listening on ${endpoint.url}`);
console.log(`serving kind=${kind}, model=${servedModel}`);
if (recorded !== undefined)
  console.log(
    `comparing each request body against ${recorded.length} bytes from ${comparePath}`,
  );
console.log("press Ctrl-C to stop");

// Poll rather than exit: a replay is a human-scale action, and a fixture that
// stopped after a fixed number of requests would refuse the second attempt with a
// connection error nobody would explain correctly.
let reported = 0;
const timer = setInterval(() => {
  while (reported < endpoint.bodies.length) {
    const body = endpoint.bodies[reported] ?? "";
    console.log(`request ${reported + 1}: ${body.length} bytes`);
    if (recorded !== undefined)
      console.log(
        body === recorded
          ? "  identical to the recorded payload, byte for byte"
          : "  DIFFERS from the recorded payload",
      );
    reported += 1;
  }
}, 200);

process.on("SIGINT", () => {
  clearInterval(timer);
  void endpoint.close().then(() => process.exit(0));
});
