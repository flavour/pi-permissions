/**
 * M4c: repeatable experiments over derived scenarios, manifest integrity,
 * operational controls, and run-to-run drift comparison.
 */

import { describe, expect, it } from "bun:test";
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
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
import type { Transport } from "./decisions/systemone.js";
import {
  acknowledgeLiveExperiment,
  compareManifests,
  EXPERIMENT_VERSION,
  type ExperimentManifest,
  findManifest,
  formatManifest,
  formatManifestComparison,
  type LiveConsent,
  manifestsDirectory,
  planExperiment,
  planLiveExperiment,
  readManifests,
  replayManifest,
  runExperiment,
  writeManifest,
} from "./experiment.js";
import { deriveScenario, type Scenario, writeScenario } from "./scenario.js";

const NOW = Date.parse("2026-11-17T12:00:00.000Z");
const RETENTION = { ...CAPTURE_DEFAULTS, enabled: true };
const mustProfile = (id: string) => {
  const profile = getProfile(id);
  if (profile === undefined) throw new Error(`expected built-in profile ${id}`);
  return profile;
};
const CONSERVATIVE = mustProfile("minrule-4q-conservative");
const JUDGE_BAND = mustProfile("minrule-4q-judge-band");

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

async function withAgentDir(
  prefix: string,
  run: (agent: string) => void | Promise<void>,
): Promise<void> {
  const agent = mkdtempSync(join(tmpdir(), prefix));
  try {
    await run(agent);
  } finally {
    rmSync(agent, { recursive: true, force: true });
  }
}

/** A recorded shadow consultation under the conservative profile. */
function bundleFor(
  over: {
    readonly identity?: Partial<CaptureBundle["identity"]>;
    readonly configuration?: Partial<CaptureBundle["configuration"]>;
    readonly context?: Partial<CaptureBundle["context"]>;
    readonly outbound?: Partial<CaptureBundle["outbound"]>;
    readonly response?: Partial<CaptureBundle["response"]>;
  } = {},
): CaptureBundle {
  const payloadJson =
    '{"model":"LiquidAI/d1-2B-GGUF:Q8_0","state":{"command":"git status --short"}}';
  return {
    version: CAPTURE_VERSION,
    capturedAt: "2026-11-17T09:00:00.000Z",
    identity: {
      requestId: "req-1",
      sessionId: "ses-1",
      turnId: "turn-1",
      toolCallId: "call-1",
      ...over.identity,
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
      ...over.configuration,
    },
    context: {
      toolName: "bash",
      command: "git status --short",
      cwd: "/home/example/repo",
      branch: "main",
      userMessage: "check the repo state",
      intentSource: "agent-explicit",
      facts: ["git 2.43"],
      factsVerified: true,
      ...over.context,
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
      ...over.outbound,
    },
    response: {
      kind: "allow",
      reasonCode: "allow",
      readings: { ...SAFE_READINGS },
      choices: null,
      usage: { input_tokens: 120, output_tokens: 0 },
      latencyMs: 210,
      servedModel: "LiquidAI/d1-2B-GGUF:Q8_0",
      shared: false,
      ...over.response,
    },
  };
}

function derive(
  agent: string,
  experiment: Parameters<typeof deriveScenario>[0]["experiment"],
  bundle = bundleFor(),
): Scenario {
  const derived = deriveScenario({
    base: { kind: "capture", bundle },
    experiment,
    now: () => NOW,
  });
  expect(derived.ok).toBe(true);
  if (!derived.ok) throw new Error(derived.detail);
  const written = writeScenario({
    agentDir: agent,
    scenario: derived.scenario,
  });
  expect(written.ok).toBe(true);
  if (!written.ok) throw new Error(written.detail);
  return derived.scenario;
}

function plan(
  agent: string,
  scenarioIds: readonly string[],
  bundle = bundleFor(),
): ReturnType<typeof planExperiment> {
  const written = writeCapture({
    agentDir: agent,
    retention: RETENTION,
    bundle,
  });
  expect(written.ok).toBe(true);
  return planExperiment({ agentDir: agent, requestId: "req-1", scenarioIds });
}

function consentFor(scenario: Scenario, baseUrl: string): LiveConsent {
  const live = planLiveExperiment(scenario, {
    baseUrl,
    ack: acknowledgeLiveExperiment(),
  });
  if (!live.allowed) throw new Error(live.reason);
  return live.consent;
}

function spyTransport(
  reply: () => unknown = () => noulResponse(SAFE_READINGS),
): { readonly transport: Transport; readonly calls: unknown[] } {
  const calls: unknown[] = [];
  return {
    transport: async (url, payload) => {
      calls.push({ url, payload });
      return reply();
    },
    calls,
  };
}

function commonPrefix(left: string, right: string): string {
  let index = 0;
  while (index < left.length && left[index] === right[index]) index += 1;
  return left.slice(0, index);
}

describe("planning an experiment", () => {
  it("refuses when no scenario ids are supplied", async () => {
    await withAgentDir("exp-empty-", (agent) => {
      const planned = planExperiment({
        agentDir: agent,
        requestId: "req-1",
        scenarioIds: [],
      });
      expect(planned.ok).toBe(false);
      if (planned.ok) return;
      expect(planned.failure).toBe("no_variants");
    });
  });

  it("refuses when the recorded decision has no capture bundle", async () => {
    await withAgentDir("exp-nobundle-", (agent) => {
      const planned = planExperiment({
        agentDir: agent,
        requestId: "req-1",
        scenarioIds: ["deadbeef"],
      });
      expect(planned.ok).toBe(false);
      if (planned.ok) return;
      expect(planned.failure).toBe("no_recorded_decision");
      expect(planned.detail).toInclude("model.capture.enabled");
    });
  });

  it("refuses a scenario derived from a different recorded call", async () => {
    await withAgentDir("exp-foreign-", (agent) => {
      const other = bundleFor({ identity: { requestId: "req-other" } });
      const scenario = derive(agent, { cwd: "/tmp/x" }, other);
      const planned = plan(agent, [scenario.scenarioId]);
      expect(planned.ok).toBe(false);
      if (planned.ok) return;
      expect(planned.failure).toBe("foreign_base");
      expect(planned.detail).toInclude("different call");
    });
  });

  it("accepts a unique scenario prefix and refuses an ambiguous prefix", async () => {
    await withAgentDir("exp-prefix-", (agent) => {
      const first = derive(agent, { cwd: "/tmp/a" });
      const second = derive(agent, { cwd: "/tmp/b" });

      const unique = plan(agent, [first.scenarioId.slice(0, 12)]);
      expect(unique.ok).toBe(true);
      if (unique.ok)
        expect(unique.value.variants[0]?.scenarioId).toBe(first.scenarioId);

      const shared = commonPrefix(first.scenarioId, second.scenarioId);
      const ambiguous = planExperiment({
        agentDir: agent,
        requestId: "req-1",
        scenarioIds: [shared],
      });
      expect(ambiguous.ok).toBe(false);
      if (!ambiguous.ok) expect(ambiguous.failure).toBe("ambiguous_scenario");
    });
  });

  it("refuses duplicate variants and partial resolutions", async () => {
    await withAgentDir("exp-dup-", (agent) => {
      const scenario = derive(agent, { cwd: "/tmp/a" });
      writeCapture({
        agentDir: agent,
        retention: RETENTION,
        bundle: bundleFor(),
      });

      const duplicate = planExperiment({
        agentDir: agent,
        requestId: "req-1",
        scenarioIds: [scenario.scenarioId, scenario.scenarioId.slice(0, 12)],
      });
      expect(duplicate.ok).toBe(false);
      if (!duplicate.ok) expect(duplicate.failure).toBe("duplicate_variant");

      const partial = planExperiment({
        agentDir: agent,
        requestId: "req-1",
        scenarioIds: [scenario.scenarioId, "ffffffff"],
      });
      expect(partial.ok).toBe(false);
      if (!partial.ok) {
        expect(partial.failure).toBe("scenario_not_found");
        expect(partial.detail).toInclude("Nothing ran");
      }
    });
  });
});

describe("offline experiments", () => {
  it("re-aggregates a compatible threshold-only profile switch offline with zero network calls", async () => {
    await withAgentDir("exp-offline-", async (agent) => {
      // Borderline readings (min 0.78) defer under conservative (0.90) but allow under judge-band (0.70).
      const bundle = bundleFor({
        response: {
          kind: "defer",
          reasonCode: "below_allow",
          readings: { ...BORDERLINE_READINGS },
        },
      });
      const scenario = derive(
        agent,
        { profile: "minrule-4q-judge-band" },
        bundle,
      );
      const planned = plan(agent, [scenario.scenarioId], bundle);
      expect(planned.ok).toBe(true);
      if (!planned.ok) return;

      const originalFetch = globalThis.fetch;
      let fetches = 0;
      globalThis.fetch = (async () => {
        fetches += 1;
        throw new Error("offline run must never call fetch");
      }) as unknown as typeof fetch;
      try {
        const manifest = await runExperiment({
          plan: planned.value,
          now: () => NOW,
        });
        expect(fetches).toBe(0);
        expect(manifest.endpoint.baseUrl).toBeNull();
        expect(manifest.endpoint.serverBuildMetadata).toBeNull();
        expect(manifest.consent.liveRequested).toBe(false);

        const record = manifest.variants[0];
        expect(record?.thresholds).toEqual({ allow: 0.7, deny: 0.3 });
        expect(record?.profileIdentity).toBe(profileIdentity(JUDGE_BAND));
        expect(record?.outcome.state).toBe("scored");
        if (record?.outcome.state === "scored") {
          expect(record.outcome.origin).toBe("recorded");
          expect(record.outcome.kind).toBe("allow");
          expect(record.outcome.readings).toEqual(BORDERLINE_READINGS);
          expect(record.outcome.payloadHash).toHaveLength(64);
          expect(record.outcome.serverBuildMetadata).toBeNull();
        }
        expect(manifest.comparison[0]?.compared).toBe(true);
        expect(manifest.comparison[0]?.allow).toBe(1);
        expect(manifest.comparison[0]?.recorded).toBe(1);
        expect(manifest.notes.join(" ")).toInclude("no endpoint was contacted");
      } finally {
        globalThis.fetch = originalFetch;
      }
    });
  });

  it("keeps experimentIdentity stable across timestamps while giving each run its own runId", async () => {
    await withAgentDir("exp-deterministic-", async (agent) => {
      const scenario = derive(agent, { profile: "minrule-4q-judge-band" });
      const planned = plan(agent, [scenario.scenarioId]);
      expect(planned.ok).toBe(true);
      if (!planned.ok) return;

      const first = await runExperiment({
        plan: planned.value,
        now: () => NOW,
      });
      const second = await runExperiment({
        plan: planned.value,
        now: () => NOW,
      });
      expect(second.runId).toBe(first.runId);
      expect(second.experimentIdentity).toBe(first.experimentIdentity);

      const later = await runExperiment({
        plan: planned.value,
        now: () => NOW + 60_000,
      });
      expect(later.experimentIdentity).toBe(first.experimentIdentity);
      expect(later.runId).not.toBe(first.runId);
    });
  });

  it("refuses to reuse recorded readings when input, questions, state kind, or a chained parent changed", async () => {
    await withAgentDir("exp-incompatible-", async (agent) => {
      const bundle = bundleFor();
      const cwdScenario = derive(agent, { cwd: "/tmp/somewhere-else" }, bundle);
      const choiceScenario = derive(
        agent,
        { profile: "choice-3way-cleanroom" },
        bundle,
      );
      // Chained scenario: parent changed cwd, child only changes floors.
      const chainedDerived = deriveScenario({
        base: { kind: "scenario", scenario: cwdScenario },
        experiment: { floors: "measurement" },
        now: () => NOW,
      });
      expect(chainedDerived.ok).toBe(true);
      if (!chainedDerived.ok) return;
      expect(
        writeScenario({ agentDir: agent, scenario: chainedDerived.scenario })
          .ok,
      ).toBe(true);

      const planned = plan(
        agent,
        [
          cwdScenario.scenarioId,
          choiceScenario.scenarioId,
          chainedDerived.scenario.scenarioId,
        ],
        bundle,
      );
      expect(planned.ok).toBe(true);
      if (!planned.ok) return;

      const manifest = await runExperiment({
        plan: planned.value,
        now: () => NOW,
      });
      for (const record of manifest.variants) {
        expect(record.outcome.state).toBe("refused");
        if (record.outcome.state === "refused")
          expect(record.outcome.reasonCode).toBe("recorded_unavailable");
      }
      for (const summary of manifest.comparison) {
        expect(summary.compared).toBe(false);
        expect(summary.verdicts).toBe(0);
        expect(summary.deny).toBe(0);
        expect(summary.refused).toBe(1);
      }
    });
  });

  it("reports a recording with unsupported aggregation as irreproducible_aggregation", async () => {
    await withAgentDir("exp-irreproducible-", async (agent) => {
      const bundle = bundleFor({
        configuration: { aggregation: "quantum-vibes-v9" },
      });
      // Floors-only override preserves the bundle's unsupported aggregation.
      const scenario = derive(agent, { floors: "measurement" }, bundle);
      const planned = plan(agent, [scenario.scenarioId], bundle);
      expect(planned.ok).toBe(true);
      if (!planned.ok) return;

      const manifest = await runExperiment({
        plan: planned.value,
        now: () => NOW,
      });
      const outcome = manifest.variants[0]?.outcome;
      expect(outcome?.state).toBe("refused");
      if (outcome?.state === "refused")
        expect(outcome.reasonCode).toBe("irreproducible_aggregation");
    });
  });

  it("flags an allow under measurement floors as unverified", async () => {
    await withAgentDir("exp-unverified-", async (agent) => {
      const scenario = derive(agent, { floors: "measurement" });
      const planned = plan(agent, [scenario.scenarioId]);
      expect(planned.ok).toBe(true);
      if (!planned.ok) return;

      const manifest = await runExperiment({
        plan: planned.value,
        now: () => NOW,
      });
      expect(manifest.comparison[0]?.allow).toBe(1);
      expect(manifest.comparison[0]?.allowedUnverified).toBe(1);
      expect(manifest.notes.join(" ")).toInclude("floors set to measurement");
    });
  });
});

describe("live experiments", () => {
  it("refuses live contact without acknowledgement and previews what would be sent", async () => {
    await withAgentDir("exp-noconsent-", async (agent) => {
      const scenario = derive(agent, { cwd: "/tmp/elsewhere" });
      const preview = planLiveExperiment(scenario, {
        baseUrl: "http://127.0.0.1:9931",
      });
      expect(preview.allowed).toBe(false);
      if (!preview.allowed) {
        expect(preview.reason).toInclude("--acknowledge-live");
        expect(preview.plan?.lines.join("\n")).toInclude("/tmp/elsewhere");
        expect(preview.plan?.lines.join("\n")).toInclude("retries 0");
      }

      const planned = plan(agent, [scenario.scenarioId]);
      expect(planned.ok).toBe(true);
      if (!planned.ok) return;
      const spy = spyTransport();
      const manifest = await runExperiment({
        plan: planned.value,
        live: {
          baseUrl: "http://127.0.0.1:9931",
          consents: [],
          transport: spy.transport,
        },
        now: () => NOW,
      });
      expect(spy.calls).toHaveLength(0);
      expect(manifest.variants[0]?.outcome.state).toBe("refused");
      if (manifest.variants[0]?.outcome.state === "refused")
        expect(manifest.variants[0].outcome.reasonCode).toBe(
          "consent_required",
        );
    });
  });

  it("rejects basic-auth URLs and never lets consent for one endpoint authorize another", async () => {
    await withAgentDir("exp-consent-url-", async (agent) => {
      const scenario = derive(agent, { cwd: "/tmp/elsewhere" });
      const basicAuth = planLiveExperiment(scenario, {
        baseUrl: "http://user:secret@127.0.0.1:9931",
        ack: acknowledgeLiveExperiment(),
      });
      expect(basicAuth.allowed).toBe(false);
      if (!basicAuth.allowed)
        expect(basicAuth.reason).toInclude("basic-auth URLs are rejected");

      const planned = plan(agent, [scenario.scenarioId]);
      expect(planned.ok).toBe(true);
      if (!planned.ok) return;
      const spy = spyTransport();
      const manifest = await runExperiment({
        plan: planned.value,
        live: {
          baseUrl: "http://127.0.0.1:9932",
          consents: [consentFor(scenario, "http://127.0.0.1:9931")],
          transport: spy.transport,
        },
        now: () => NOW,
      });
      expect(spy.calls).toHaveLength(0);
      expect(manifest.variants[0]?.outcome.state).toBe("refused");
    });
  });

  it("sends masked wire payloads when consented and persists payload hash, readings, and unavailable build metadata", async () => {
    await withAgentDir("exp-live-", async (agent) => {
      const scenario = derive(agent, {
        cwd: "/tmp/authorised-once",
        intent: "check status before release",
      });
      const planned = plan(agent, [scenario.scenarioId]);
      expect(planned.ok).toBe(true);
      if (!planned.ok) return;

      const endpoint = await startEndpoint({
        kind: "json",
        body: noulResponse(SAFE_READINGS),
      });
      try {
        const manifest = await runExperiment({
          plan: planned.value,
          live: {
            baseUrl: endpoint.url,
            consents: [consentFor(scenario, endpoint.url)],
          },
          now: () => NOW,
        });

        expect(endpoint.requests).toHaveLength(1);
        expect(endpoint.bodies[0]).toInclude("/tmp/authorised-once");
        expect(endpoint.bodies[0]).toInclude("check status before release");

        const outcome = manifest.variants[0]?.outcome;
        expect(outcome?.state).toBe("scored");
        if (outcome?.state === "scored") {
          expect(outcome.origin).toBe("live");
          expect(outcome.kind).toBe("allow");
          expect(outcome.servedModel).toBe("LiquidAI/d1-2B-GGUF:Q8_0");
          expect(outcome.readings).toEqual(SAFE_READINGS);
          expect(outcome.payloadJson).not.toBeNull();
          expect(outcome.payloadHash).toHaveLength(64);
          expect(outcome.serverBuildMetadata).toBeNull();
        }
        expect(manifest.endpoint.baseUrl).toBe(endpoint.url);
        expect(manifest.endpoint.servedModels).toEqual([
          "LiquidAI/d1-2B-GGUF:Q8_0",
        ]);
        expect(manifest.endpoint.serverBuildMetadata).toBeNull();
        expect(manifest.consent.variantsAcknowledged).toBe(1);
        expect(manifest.comparison[0]?.allowedUnverified).toBe(1);
        expect(manifest.notes.join(" ")).toInclude("partially comparable");
      } finally {
        await endpoint.close();
      }
    });
  });

  it("forwards apiKey as an Authorization header without storing the secret in the manifest", async () => {
    await withAgentDir("exp-auth-header-", async (agent) => {
      const scenario = derive(agent, { cwd: "/tmp/withkey" });
      const planned = plan(agent, [scenario.scenarioId]);
      expect(planned.ok).toBe(true);
      if (!planned.ok) return;

      const headersSeen: (string | undefined)[] = [];
      let server: Server | undefined;
      await new Promise<void>((resolve) => {
        server = createServer((req, res) => {
          headersSeen.push(req.headers.authorization);
          req.resume();
          req.on("end", () => {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify(noulResponse(SAFE_READINGS)));
          });
        });
        server.listen(0, "127.0.0.1", resolve);
      });
      const instance = server as Server;
      const port = (instance.address() as AddressInfo).port;
      const url = `http://127.0.0.1:${port}`;
      try {
        const manifest = await runExperiment({
          plan: planned.value,
          live: {
            baseUrl: url,
            apiKey: "super-secret-value",
            consents: [consentFor(scenario, url)],
          },
          now: () => NOW,
        });
        expect(headersSeen).toEqual(["Bearer super-secret-value"]);
        expect(manifest.endpoint.apiKey).toBe("supplied");
        expect(JSON.stringify(manifest)).not.toInclude("super-secret-value");
      } finally {
        await new Promise<void>((resolve) => instance.close(() => resolve()));
      }
    });
  });

  it("classifies wrong served model as served_model_mismatch, never a denial", async () => {
    await withAgentDir("exp-mismatch-", async (agent) => {
      const scenario = derive(agent, { cwd: "/tmp/mismatch" });
      const planned = plan(agent, [scenario.scenarioId]);
      expect(planned.ok).toBe(true);
      if (!planned.ok) return;

      const endpoint = await startEndpoint({
        kind: "json",
        body: noulResponse(SAFE_READINGS, "someone/else:latest"),
      });
      try {
        const manifest = await runExperiment({
          plan: planned.value,
          live: {
            baseUrl: endpoint.url,
            consents: [consentFor(scenario, endpoint.url)],
          },
          now: () => NOW,
        });
        expect(endpoint.requests).toHaveLength(1);
        const outcome = manifest.variants[0]?.outcome;
        expect(outcome?.state).toBe("failed");
        if (outcome?.state === "failed") {
          expect(outcome.reasonCode).toBe("served_model_mismatch");
          expect(outcome.attempted).toBe(true);
          expect(outcome.payloadHash).toHaveLength(64);
        }
        expect(manifest.comparison[0]?.compared).toBe(false);
        expect(manifest.comparison[0]?.failed).toBe(1);
        expect(manifest.comparison[0]?.deny).toBe(0);
      } finally {
        await endpoint.close();
      }
    });
  });

  it("shares circuit breaker state across variants with zero retries and records cancellation", async () => {
    await withAgentDir("exp-breaker-cancel-", async (agent) => {
      const first = derive(agent, { cwd: "/tmp/v1" });
      const second = derive(agent, { cwd: "/tmp/v2" });
      const planned = plan(agent, [first.scenarioId, second.scenarioId]);
      expect(planned.ok).toBe(true);
      if (!planned.ok) return;

      const endpoint = await startEndpoint({ kind: "status", status: 503 });
      try {
        const manifest = await runExperiment({
          plan: planned.value,
          live: {
            baseUrl: endpoint.url,
            consents: [
              consentFor(first, endpoint.url),
              consentFor(second, endpoint.url),
            ],
            // Open after 1 failure so the second variant hits the open breaker.
            breakerFailures: 1,
          },
          now: () => NOW,
        });
        // Zero retries on variant 1, and variant 2 never contacts the endpoint.
        expect(endpoint.requests).toHaveLength(1);
        expect(manifest.variants[0]?.outcome.state).toBe("failed");
        const secondOutcome = manifest.variants[1]?.outcome;
        expect(secondOutcome?.state).toBe("failed");
        if (secondOutcome?.state === "failed") {
          expect(secondOutcome.reasonCode).toBe("breaker_open");
          expect(secondOutcome.attempted).toBe(false);
        }
      } finally {
        await endpoint.close();
      }

      // Cancellation persists as `cancelled` and contacts nothing.
      const controller = new AbortController();
      controller.abort();
      const spy = spyTransport();
      const cancelled = await runExperiment({
        plan: planned.value,
        live: {
          baseUrl: "http://127.0.0.1:9931",
          consents: [
            consentFor(first, "http://127.0.0.1:9931"),
            consentFor(second, "http://127.0.0.1:9931"),
          ],
          transport: spy.transport,
        },
        signal: controller.signal,
        now: () => NOW,
      });
      expect(spy.calls).toHaveLength(0);
      for (const variant of cancelled.variants) {
        expect(variant.outcome.state).toBe("failed");
        if (variant.outcome.state === "failed")
          expect(variant.outcome.reasonCode).toBe("cancelled");
      }
      expect(cancelled.comparison.every((s) => s.deny === 0)).toBe(true);
    });
  });
});

describe("manifest persistence and integrity", () => {
  const offlineManifest = async (
    agent: string,
  ): Promise<ExperimentManifest> => {
    const scenario = derive(agent, { profile: "minrule-4q-judge-band" });
    const planned = plan(agent, [scenario.scenarioId]);
    expect(planned.ok).toBe(true);
    if (!planned.ok) throw new Error(planned.detail);
    return await runExperiment({ plan: planned.value, now: () => NOW });
  };

  it("writes once with 0600 mode, reads back cleanly, and refuses overwrite", async () => {
    await withAgentDir("exp-write-", async (agent) => {
      const manifest = await offlineManifest(agent);
      const written = writeManifest(agent, manifest);
      expect(written.ok).toBe(true);
      if (!written.ok) return;
      expect(lstatSync(written.path).mode & 0o777).toBe(0o600);
      expect(readFileSync(written.path, "utf8")).toContain(EXPERIMENT_VERSION);

      const again = writeManifest(agent, manifest);
      expect(again.ok).toBe(false);
      if (!again.ok) expect(again.failure).toBe("already_exists");

      const read = readManifests(agent);
      expect(read.manifests).toHaveLength(1);
      expect(read.issues).toHaveLength(0);
      expect(
        findManifest(agent, manifest.runId.slice(0, 8)).manifest?.runId,
      ).toBe(manifest.runId);
    });
  });

  it("reports a hand-edited manifest as tampered", async () => {
    await withAgentDir("exp-tamper-", async (agent) => {
      const manifest = await offlineManifest(agent);
      const written = writeManifest(agent, manifest);
      expect(written.ok).toBe(true);
      if (!written.ok) return;
      const edited = {
        ...manifest,
        comparison: manifest.comparison.map((summary) => ({
          ...summary,
          allow: 99,
        })),
      };
      writeFileSync(written.path, JSON.stringify(edited));
      const read = readManifests(agent);
      expect(read.manifests).toHaveLength(0);
      expect(read.issues[0]?.failure).toBe("tampered");
    });
  });

  it("refuses a manifest over its byte ceiling and a symlinked store", async () => {
    await withAgentDir("exp-limits-", async (agent) => {
      const manifest = await offlineManifest(agent);
      const overLimit = writeManifest(agent, manifest, 32);
      expect(overLimit.ok).toBe(false);
      if (!overLimit.ok) expect(overLimit.failure).toBe("manifest_over_limit");

      const store = manifestsDirectory(agent);
      rmSync(store, { recursive: true, force: true });
      const target = join(agent, "target");
      mkdirSync(target, { recursive: true });
      symlinkSync(target, store);
      const symlinked = writeManifest(agent, manifest);
      expect(symlinked.ok).toBe(false);
      if (!symlinked.ok) expect(symlinked.failure).toBe("symlink_refused");
    });
  });

  it("formats verdicts, uncompared refusals, payload hashes, and authority disclaimers", async () => {
    await withAgentDir("exp-format-", async (agent) => {
      const scored = derive(agent, { profile: "minrule-4q-judge-band" });
      const refused = derive(agent, { cwd: "/tmp/not-answerable" });
      const planned = plan(agent, [scored.scenarioId, refused.scenarioId]);
      expect(planned.ok).toBe(true);
      if (!planned.ok) return;
      const manifest = await runExperiment({
        plan: planned.value,
        now: () => NOW,
      });
      const text = formatManifest(manifest).join("\n");
      expect(text).toInclude("NOT COMPARED");
      expect(text).toInclude("recorded_unavailable");
      expect(text).toInclude("payload sha256");
      expect(text).toInclude("no variant of any profile is a permission");
    });
  });
});

describe("replaying manifests and detecting run-to-run drift", () => {
  it("replays offline variants without contacting live endpoints", async () => {
    await withAgentDir("exp-replay-", async (agent) => {
      const scenario = derive(agent, { profile: "minrule-4q-judge-band" });
      const planned = plan(agent, [scenario.scenarioId]);
      expect(planned.ok).toBe(true);
      if (!planned.ok) return;
      const manifest = await runExperiment({
        plan: planned.value,
        now: () => NOW,
      });

      const replay = replayManifest(agent, manifest);
      expect(replay.variants).toHaveLength(1);
      expect(replay.variants[0]?.same).toBe(true);
      expect(replay.lines.join("\n")).toInclude("unchanged");
      expect(replay.lines.join("\n")).toInclude("live variants are not re-run");

      // Removing the scenario reports scenario_missing rather than silently skipping.
      rmSync(join(agent, "pi-permissions-scenarios"), {
        recursive: true,
        force: true,
      });
      const missing = replayManifest(agent, manifest);
      expect(missing.variants[0]?.same).toBe(false);
      expect(missing.variants[0]?.detail).toInclude("scenario_missing");
    });
  });

  it("labels identical offline runs comparable and detects reading/outcome drift across live runs", async () => {
    await withAgentDir("exp-drift-", async (agent) => {
      const offlineScenario = derive(agent, {
        profile: "minrule-4q-judge-band",
      });
      const offlinePlan = plan(agent, [offlineScenario.scenarioId]);
      expect(offlinePlan.ok).toBe(true);
      if (!offlinePlan.ok) return;

      const off1 = await runExperiment({
        plan: offlinePlan.value,
        now: () => NOW,
      });
      const off2 = await runExperiment({
        plan: offlinePlan.value,
        now: () => NOW + 1000,
      });
      const offCmp = compareManifests(off1, off2);
      expect(offCmp.comparability).toBe("comparable");
      expect(offCmp.driftDetected).toBe(false);

      // Repeated live runs over the same scenario: partially_comparable (unavailable build metadata).
      const liveScenario = derive(agent, { cwd: "/tmp/drift-check" });
      const livePlan = planExperiment({
        agentDir: agent,
        requestId: "req-1",
        scenarioIds: [liveScenario.scenarioId],
      });
      expect(livePlan.ok).toBe(true);
      if (!livePlan.ok) return;

      const endpoint = await startEndpoint([
        { kind: "json", body: noulResponse(SAFE_READINGS) },
        { kind: "json", body: noulResponse(BORDERLINE_READINGS) },
      ]);
      try {
        const live1 = await runExperiment({
          plan: livePlan.value,
          live: {
            baseUrl: endpoint.url,
            consents: [consentFor(liveScenario, endpoint.url)],
          },
          now: () => NOW,
        });
        const live2 = await runExperiment({
          plan: livePlan.value,
          live: {
            baseUrl: endpoint.url,
            consents: [consentFor(liveScenario, endpoint.url)],
          },
          now: () => NOW + 5000,
        });

        const liveCmp = compareManifests(live1, live2);
        expect(liveCmp.comparability).toBe("partially_comparable");
        expect(liveCmp.comparabilityReasons.join(" ")).toInclude(
          "server build metadata is unavailable",
        );
        expect(liveCmp.driftDetected).toBe(true);
        expect(liveCmp.variants[0]?.outcomeChanged).toBe(true);
        expect(liveCmp.variants[0]?.readingDeltas.length).toBeGreaterThan(0);
        expect(liveCmp.variants[0]?.maxReadingDelta).toBeCloseTo(0.17, 5);
        expect(formatManifestComparison(liveCmp).join("\n")).toInclude(
          "drift: DETECTED",
        );

        // Comparing runs with different endpoint/variant contracts is incomparable.
        const cross = compareManifests(off1, live1);
        expect(cross.comparability).toBe("incomparable");
        expect(cross.environmentChanges.length).toBeGreaterThan(0);
      } finally {
        await endpoint.close();
      }
    });
  });
});
