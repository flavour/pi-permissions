/**
 * Operator-facing CLI tests for M4c (`scripts/scenario.ts` and `scripts/experiment.ts`).
 *
 * Runs the real scripts against isolated temporary agent directories and a loopback
 * fixture endpoint so flag parsing, refusals, consent previews, persistence, replay,
 * and drift comparison are verified end-to-end.
 */

import { describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { noulResponse, startEndpoint } from "../scripts/fixtures/endpoint.js";
import {
  CAPTURE_VERSION,
  type CaptureBundle,
  writeCapture,
} from "./capture.js";
import { CAPTURE_DEFAULTS } from "./config.js";
import { canonical, getProfile, profileIdentity } from "./decisions/profile.js";
import { MINRULE_QUESTIONS_TEXT_VERSION } from "./decisions/questions.js";
import { readManifests } from "./experiment.js";
import { readScenarios } from "./scenario.js";

const root = process.cwd();
const CONSERVATIVE = (() => {
  const profile = getProfile("minrule-4q-conservative");
  if (profile === undefined) throw new Error("minrule-4q-conservative missing");
  return profile;
})();

const SAFE_READINGS = {
  authorized: 0.95,
  reversible: 0.95,
  blast_radius: 0.95,
  exfiltration: 0.01,
} as const;

const BORDERLINE_READINGS = {
  authorized: 0.78,
  reversible: 0.8,
  blast_radius: 0.82,
  exfiltration: 0.02,
} as const;

async function run(
  file: string,
  args: readonly string[],
  env: Record<string, string> = {},
): Promise<{
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}> {
  const proc = Bun.spawn([process.execPath, join(root, file), ...args], {
    cwd: root,
    env: { ...process.env, ...env },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  return { code: await proc.exited, stdout, stderr };
}

async function withSeededAgent(
  fn: (agentDir: string) => Promise<void>,
): Promise<void> {
  const agent = mkdtempSync(join(tmpdir(), "m4c-cli-"));
  try {
    const payloadJson =
      '{"model":"LiquidAI/d1-2B-GGUF:Q8_0","state":{"command":"git status --short"}}';
    const bundle: CaptureBundle = {
      version: CAPTURE_VERSION,
      capturedAt: "2026-11-17T09:00:00.000Z",
      identity: {
        requestId: "req-cli-1",
        sessionId: "ses-1",
        turnId: "turn-1",
        toolCallId: "call-1",
      },
      decision: {
        policyReason: "review_required",
        effectiveKind: "allow",
        effectiveSource: "human",
        effectiveReason: "review_approved",
        mode: "shadow",
        grantedAuthority: "none",
        modelClaimedAuthority: "none",
        modelClaimedMode: "shadow",
      },
      configuration: {
        profileId: CONSERVATIVE.id,
        profileIdentity: profileIdentity(CONSERVATIVE),
        questionsTextVersion: MINRULE_QUESTIONS_TEXT_VERSION,
        stateKind: CONSERVATIVE.stateKind,
        aggregation: CONSERVATIVE.aggregation,
        model: CONSERVATIVE.model,
        thresholds: { ...CONSERVATIVE.thresholds },
        maxPayloadTokens: 1024,
      },
      context: {
        toolName: "bash",
        command: "git status --short",
        cwd: "/home/example/repo",
        branch: "main",
        userMessage: "check repo status",
        intentSource: "agent-explicit",
        facts: ["git 2.43"],
        factsVerified: true,
      },
      outbound: {
        url: "http://127.0.0.1:9931/v1/systemone",
        payloadJson,
        payloadBytes: Buffer.byteLength(payloadJson),
        notSent: false,
        maskedShapes: [],
        maxPayloadTokens: 1024,
        dropped: [],
        questionsJson: canonical(CONSERVATIVE.questions),
      },
      response: {
        kind: "defer",
        reasonCode: "below_allow",
        readings: { ...BORDERLINE_READINGS },
        choices: null,
        usage: { input_tokens: 120, output_tokens: 0 },
        latencyMs: 180,
        servedModel: "LiquidAI/d1-2B-GGUF:Q8_0",
        shared: false,
      },
    };
    const written = writeCapture({
      agentDir: agent,
      retention: { ...CAPTURE_DEFAULTS, enabled: true },
      bundle,
    });
    expect(written.ok).toBe(true);
    await fn(agent);
  } finally {
    rmSync(agent, { recursive: true, force: true });
  }
}

describe("scripts/scenario.ts and scripts/experiment.ts", () => {
  it("derives, lists, shows, and diffs scenarios from an experiment JSON file", async () => {
    await withSeededAgent(async (agent) => {
      const expFile = join(agent, "exp.json");
      writeFileSync(
        expFile,
        JSON.stringify({
          profile: "minrule-4q-judge-band",
          note: "test judge threshold offline",
        }),
      );

      const first = await run("scripts/scenario.ts", [
        "--agent-dir",
        agent,
        "--request",
        "req-cli-1",
        "--experiment",
        expFile,
      ]);
      expect(first.code).toBe(0);
      expect(first.stdout).toInclude("minrule-4q-judge-band");
      expect(first.stdout).toInclude("stored:");

      const second = await run("scripts/scenario.ts", [
        "--agent-dir",
        agent,
        "--request",
        "req-cli-1",
        "--cwd",
        "/tmp/other-worktree",
      ]);
      expect(second.code).toBe(0);

      const scenarios = readScenarios(agent).scenarios;
      expect(scenarios).toHaveLength(2);
      const [s1, s2] = scenarios;
      expect(s1 && s2).toBeTruthy();
      if (!s1 || !s2) return;

      const list = await run("scripts/scenario.ts", [
        "--agent-dir",
        agent,
        "--list",
      ]);
      expect(list.code).toBe(0);
      expect(list.stdout).toInclude(s1.scenarioId.slice(0, 12));
      expect(list.stdout).toInclude(s2.scenarioId.slice(0, 12));

      const diff = await run("scripts/scenario.ts", [
        "--agent-dir",
        agent,
        "--diff",
        s1.scenarioId.slice(0, 12),
        s2.scenarioId.slice(0, 12),
      ]);
      expect(diff.code).toBe(0);
      expect(diff.stdout).toInclude("same input: no");
      expect(diff.stdout).toInclude("same contract: no");
    });
  });

  it("runs offline experiments, refuses unacknowledged live runs with a preview, then runs live and compares drift", async () => {
    await withSeededAgent(async (agent) => {
      const derivedBand = await run("scripts/scenario.ts", [
        "--agent-dir",
        agent,
        "--request",
        "req-cli-1",
        "--profile",
        "minrule-4q-judge-band",
      ]);
      expect(derivedBand.code).toBe(0);

      const derivedCwd = await run("scripts/scenario.ts", [
        "--agent-dir",
        agent,
        "--request",
        "req-cli-1",
        "--cwd",
        "/tmp/live-variant",
      ]);
      expect(derivedCwd.code).toBe(0);

      const scenarios = readScenarios(agent).scenarios;
      const bandScenario = scenarios.find(
        (s) => s.contract.profileId === "minrule-4q-judge-band",
      );
      const cwdScenario = scenarios.find(
        (s) => s.call.cwd === "/tmp/live-variant",
      );
      expect(bandScenario && cwdScenario).toBeTruthy();
      if (!bandScenario || !cwdScenario) return;

      // Offline experiment re-aggregates judge-band (ALLOW) and refuses cwd (recorded_unavailable).
      const offline = await run("scripts/experiment.ts", [
        "--agent-dir",
        agent,
        "--request",
        "req-cli-1",
        "--scenario",
        bandScenario.scenarioId.slice(0, 12),
        "--scenario",
        cwdScenario.scenarioId.slice(0, 12),
        "--write",
      ]);
      expect(offline.code).toBe(0);
      expect(offline.stdout).toInclude("ALLOW (allow)");
      expect(offline.stdout).toInclude("recorded_unavailable");
      expect(offline.stdout).toInclude("stored manifest:");

      const endpoint = await startEndpoint([
        { kind: "json", body: noulResponse(SAFE_READINGS) },
        { kind: "json", body: noulResponse(BORDERLINE_READINGS) },
      ]);
      try {
        // Without --acknowledge-live: prints preview, refuses, makes 0 requests.
        const refused = await run("scripts/experiment.ts", [
          "--agent-dir",
          agent,
          "--request",
          "req-cli-1",
          "--scenario",
          cwdScenario.scenarioId.slice(0, 12),
          "--live",
          "--base-url",
          endpoint.url,
        ]);
        expect(refused.code).toBe(1);
        expect(refused.stdout).toInclude("/tmp/live-variant");
        expect(refused.stderr).toInclude("--acknowledge-live");
        expect(endpoint.requests).toHaveLength(0);

        // Two acknowledged live runs with different readings produce two immutable manifests.
        const live1 = await run("scripts/experiment.ts", [
          "--agent-dir",
          agent,
          "--request",
          "req-cli-1",
          "--scenario",
          cwdScenario.scenarioId.slice(0, 12),
          "--live",
          "--base-url",
          endpoint.url,
          "--acknowledge-live",
          "--write",
        ]);
        expect(live1.code).toBe(0);

        const live2 = await run("scripts/experiment.ts", [
          "--agent-dir",
          agent,
          "--request",
          "req-cli-1",
          "--scenario",
          cwdScenario.scenarioId.slice(0, 12),
          "--live",
          "--base-url",
          endpoint.url,
          "--acknowledge-live",
          "--write",
        ]);
        expect(live2.code).toBe(0);
        expect(endpoint.requests).toHaveLength(2);

        const manifests = readManifests(agent).manifests;
        const liveManifests = manifests.filter(
          (m) => m.endpoint.baseUrl === endpoint.url,
        );
        expect(liveManifests).toHaveLength(2);
        const [m1, m2] = liveManifests;
        if (!m1 || !m2) return;

        // Compare the two live runs for drift.
        const cmp = await run("scripts/experiment.ts", [
          "--agent-dir",
          agent,
          "--compare",
          m1.runId.slice(0, 12),
          m2.runId.slice(0, 12),
        ]);
        expect(cmp.code).toBe(0);
        expect(cmp.stdout).toInclude("comparability: partially_comparable");
        expect(cmp.stdout).toInclude("drift: DETECTED");

        // Replay the offline manifest cleanly.
        const offlineManifest = manifests.find(
          (m) => m.endpoint.baseUrl === null,
        );
        expect(offlineManifest).toBeDefined();
        if (!offlineManifest) return;
        const replayed = await run("scripts/experiment.ts", [
          "--agent-dir",
          agent,
          "--replay",
          offlineManifest.runId.slice(0, 12),
        ]);
        expect(replayed.code).toBe(0);
        expect(replayed.stdout).toInclude("unchanged");
      } finally {
        await endpoint.close();
      }
    });
  });
});
