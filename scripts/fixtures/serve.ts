#!/usr/bin/env bun
/**
 * Run the fixture decision endpoint on a loopback port.
 *
 * Lets `scripts/replay.ts --live` be exercised end-to-end against a stand-in
 * endpoint instead of a real model, so the acknowledged path can be checked
 * without asking a production endpoint about a command the operator was only
 * trying to understand.
 *
 * The server records the exact request body it received, and prints a byte-for-
 * byte comparison against the recorded payload when you give it one. That is the
 * property a live replay has to have: the bytes resent must be the bytes stored,
 * not a reconstruction of them.
 *
 * Usage:
 *   bun scripts/fixtures/serve.ts [--port 7001] [--compare <payload.json>]
 */

import { readFileSync } from "node:fs";
import { startEndpoint } from "./endpoint.ts";

function flag(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  return index === -1 ? undefined : process.argv[index + 1];
}

const port = Number(flag("port") ?? 7001);
const comparePath = flag("compare");
const recorded =
  comparePath === undefined ? undefined : readFileSync(comparePath, "utf8");

const endpoint = await startEndpoint({ kind: "json", body: {} }, port);

console.log(`fixture endpoint listening on ${endpoint.url}`);
if (recorded !== undefined)
  console.log(`comparing each request body against ${comparePath}`);
console.log("press Ctrl-C to stop");

for (let received = 0; received < 5; received += 1) {
  await new Promise((resolve) => setTimeout(resolve, 200));
  if (endpoint.bodies.length > received) {
    const body = endpoint.bodies[received] ?? "";
    console.log(`request ${received + 1}: ${body.length} bytes`);
    if (recorded !== undefined) {
      console.log(
        body === recorded
          ? "  identical to the recorded payload, byte for byte"
          : "  DIFFERS from the recorded payload",
      );
    }
  }
}

await endpoint.close();
