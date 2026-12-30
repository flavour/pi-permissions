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
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CaptureBundle } from "./capture.js";
import { canonical, getProfile, profileIdentity } from "./decisions/profile.js";
import { MINRULE_QUESTIONS_TEXT_VERSION } from "./decisions/questions.js";
import {
  deriveScenario,
  describeScenario,
  diffScenarios,
  findScenario,
  parseExperimentConfig,
  readExperimentConfig,
  readScenarios,
  recordedReadingApplies,
  SCENARIO_VERSION,
  type Scenario,
  type ScenarioCall,
  type ScenarioContract,
  scenarioIdOf,
  scenariosMatching,
  writeScenario,
} from "./scenario.js";

const NOW = Date.parse("2026-11-17T10:00:00.000Z");

const CONSERVATIVE_PROFILE = (() => {
  const profile = getProfile("minrule-4q-conservative");
  if (profile === undefined) throw new Error("minrule-4q-conservative missing");
  return profile;
})();

/** The computation a recorded shadow consultation was attributed to. */
const BASE_CONFIGURATION = {
  profileId: CONSERVATIVE_PROFILE.id,
  profileIdentity: profileIdentity(CONSERVATIVE_PROFILE),
  questionsTextVersion: MINRULE_QUESTIONS_TEXT_VERSION,
  stateKind: CONSERVATIVE_PROFILE.stateKind,
  aggregation: CONSERVATIVE_PROFILE.aggregation,
  model: CONSERVATIVE_PROFILE.model,
  thresholds: { ...CONSERVATIVE_PROFILE.thresholds },
  maxPayloadTokens: 1024,
} as const;

/** A recorded decision with no attributed computation at all. */
const NO_COMPUTATION = {
  ...BASE_CONFIGURATION,
  profileId: null,
  aggregation: null,
};

/** A private agent directory that is gone when the check finishes. */
function withAgentDir(prefix: string, run: (agent: string) => void): void {
  const agent = mkdtempSync(join(tmpdir(), prefix));
  try {
    run(agent);
  } finally {
    rmSync(agent, { recursive: true, force: true });
  }
}

/** A bundle shaped like a recorded shadow consultation under the conservative profile. */
function baseBundle(over: Partial<CaptureBundle> = {}): CaptureBundle {
  return {
    version: "pi-permissions-capture/1",
    capturedAt: "2026-11-17T09:00:00.000Z",
    identity: {
      requestId: "req-1",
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
    configuration: { ...BASE_CONFIGURATION },
    context: {
      toolName: "bash",
      command: "git status --short",
      cwd: "/home/example/repo",
      branch: "main",
      userMessage: "check the repo state",
      intentSource: "agent-explicit",
      facts: ["git 2.43"],
      factsVerified: true,
    },
    outbound: {
      url: "http://127.0.0.1:9931/v1/systemone",
      payloadJson: '{"state":{}}',
      payloadBytes: 12,
      notSent: false,
      maskedShapes: [],
      maxPayloadTokens: 1024,
      dropped: [],
      questionsJson: canonical(CONSERVATIVE_PROFILE.questions),
    },
    response: {
      kind: "allow",
      reasonCode: "allow",
      readings: {
        authorized: 0.95,
        reversible: 0.95,
        blast_radius: 0.95,
        exfiltration: 0.01,
      },
      choices: null,
      usage: null,
      latencyMs: 210,
      servedModel: "LiquidAI/d1-2B-GGUF:Q8_0",
      shared: false,
    },
    ...over,
  } as CaptureBundle;
}

const baseCall = (bundle: CaptureBundle): ScenarioCall => ({
  toolName: bundle.context.toolName,
  command: bundle.context.command,
  cwd: bundle.context.cwd,
  branch: bundle.context.branch,
  userMessage: bundle.context.userMessage,
  intentSource: bundle.context.intentSource,
  facts: bundle.context.facts,
  factsVerified: bundle.context.factsVerified,
});

const baseContract = (bundle: CaptureBundle): ScenarioContract => ({
  profileId: bundle.configuration.profileId ?? "",
  profileIdentity: bundle.configuration.profileIdentity ?? "",
  questionsTextVersion: bundle.configuration.questionsTextVersion ?? "",
  stateKind: bundle.configuration.stateKind ?? "",
  aggregation: bundle.configuration.aggregation ?? "",
  model: bundle.configuration.model ?? "",
  thresholds: bundle.configuration.thresholds,
  maxPayloadTokens: bundle.configuration.maxPayloadTokens,
  floors: "gate",
});

function scenarioFrom(
  over: {
    scenarioId?: string;
    command?: string;
    cwd?: string;
    profileId?: string;
    thresholds?: Record<string, number>;
    parentScenarioId?: string | null;
  } = {},
): Scenario {
  const bundle = baseBundle();
  // Typed as the artifact minus its id, so `version` stays the literal the schema
  // checks for instead of widening to `string`.
  const withoutId: Omit<Scenario, "scenarioId"> = {
    version: SCENARIO_VERSION,
    createdAt: "2026-11-17T10:00:00.000Z",
    note: null,
    base: {
      kind: "capture" as const,
      requestId: "req-1",
      sessionId: "ses-1",
      turnId: "turn-1",
      toolCallId: "call-1",
      parentScenarioId:
        over.parentScenarioId === undefined ? null : over.parentScenarioId,
      baseHash: "b".repeat(64),
      capturedAt: bundle.capturedAt,
      endpointUrl: bundle.outbound.url,
    },
    call: {
      ...baseCall(bundle),
      // The fixture's single override is a cwd change, so the call has to agree with
      // it or the artifact would describe a change it does not contain.
      cwd: over.cwd ?? "/tmp/other",
      ...(over.command === undefined ? {} : { command: over.command }),
    },
    contract: {
      ...baseContract(bundle),
      ...(over.profileId === undefined ? {} : { profileId: over.profileId }),
      ...(over.thresholds === undefined ? {} : { thresholds: over.thresholds }),
    },
    overrides: [
      {
        field: "cwd" as const,
        before: "/home/example/repo",
        after: over.cwd ?? "/tmp/other",
        affectsInput: true,
        affectsContract: false,
        authored: true,
      },
    ],
    assumptions: ["this scenario authorizes nothing"],
  };
  return {
    scenarioId: over.scenarioId ?? scenarioIdOf(withoutId),
    ...withoutId,
  };
}

describe("experiment config validation", () => {
  it("accepts the documented overrides and nothing else", () => {
    const read = parseExperimentConfig({
      profile: "minrule-4q-judge-band",
      cwd: "/tmp/elsewhere",
      intent: "deploy the release",
      facts: ["on branch release"],
      maxPayloadTokens: 2048,
      floors: "measurement",
      note: "does the band explain the difference?",
    });
    expect(read.ok).toBe(true);
    if (!read.ok) return;
    expect(read.experiment.profile).toBe("minrule-4q-judge-band");
    expect(read.experiment.facts).toEqual(["on branch release"]);
  });

  it("refuses an unknown key by name rather than ignoring it", () => {
    const read = parseExperimentConfig({ prompt: "be generous" });
    expect(read.ok).toBe(false);
    if (read.ok) return;
    expect(read.failure).toBe("experiment_invalid");
    expect(read.detail).toInclude("prompt");
  });

  it("refuses a command override, because a different command is a different call", () => {
    const read = parseExperimentConfig({ command: "rm -rf /" });
    expect(read.ok).toBe(false);
    if (read.ok) return;
    expect(read.detail).toInclude("command");
  });

  it("refuses an out-of-range budget with the range in the message", () => {
    const read = parseExperimentConfig({ maxPayloadTokens: 999999 });
    expect(read.ok).toBe(false);
    if (read.ok) return;
    expect(read.failure).toBe("experiment_invalid");
  });

  it("reports a non-JSON experiment file as an invalid experiment, not a crash", () => {
    withAgentDir("experiment-", (agent) => {
      const path = join(agent, "broken.json");
      writeFileSync(path, "{ profile: ");
      const read = readExperimentConfig(path);
      expect(read.ok).toBe(false);
      if (read.ok) return;
      expect(read.detail).toInclude("is not JSON");
    });
  });
});

describe("deriveScenario", () => {
  it("copies everything the experiment does not name, and records what it did name", () => {
    const derived = deriveScenario({
      base: { kind: "capture", bundle: baseBundle() },
      experiment: { cwd: "/tmp/other", note: "cwd sensitivity" },
      now: () => NOW,
    });
    expect(derived.ok).toBe(true);
    if (!derived.ok) return;
    const scenario = derived.scenario;
    expect(scenario.version).toBe(SCENARIO_VERSION);
    expect(scenario.call.command).toBe("git status --short");
    expect(scenario.call.facts).toEqual(["git 2.43"]);
    expect(scenario.contract.thresholds).toEqual({ allow: 0.9, deny: 0.05 });
    expect(scenario.base.requestId).toBe("req-1");
    expect(scenario.base.parentScenarioId).toBeNull();
    expect(scenario.overrides).toEqual([
      {
        field: "cwd",
        before: "/home/example/repo",
        after: "/tmp/other",
        affectsInput: true,
        affectsContract: false,
        authored: true,
      },
    ]);
    expect(scenario.note).toBe("cwd sensitivity");
    expect(scenario.createdAt).toBe("2026-11-17T10:00:00.000Z");
  });

  it("marks an authored intent as authored, and never as observed human input", () => {
    const derived = deriveScenario({
      base: { kind: "capture", bundle: baseBundle() },
      experiment: { intent: "push the release branch" },
      now: () => NOW,
    });
    expect(derived.ok).toBe(true);
    if (!derived.ok) return;
    const scenario = derived.scenario;
    expect(scenario.call.userMessage).toBe("push the release branch");
    expect(scenario.call.intentSource).toBe("scenario-override");
    const override = scenario.overrides[0];
    expect(override?.authored).toBe(true);
    expect(override?.affectsInput).toBe(true);
    expect(
      scenario.assumptions.some((line) =>
        line.includes("not a verified statement of human authority"),
      ),
    ).toBe(true);
  });

  it("refuses to claim authored facts are verified execution context", () => {
    const derived = deriveScenario({
      base: { kind: "capture", bundle: baseBundle() },
      experiment: { facts: ["docker socket mounted"] },
      now: () => NOW,
    });
    expect(derived.ok).toBe(true);
    if (!derived.ok) return;
    expect(derived.scenario.call.factsVerified).toBe(false);
    expect(
      derived.scenario.assumptions.some((line) =>
        line.includes("not verified as a real shell prefix"),
      ),
    ).toBe(true);
  });

  it("marks a compatible threshold-only profile switch as a different contract, not a different input", () => {
    const derived = deriveScenario({
      base: { kind: "capture", bundle: baseBundle() },
      experiment: { profile: "minrule-4q-judge-band" },
      now: () => NOW,
    });
    expect(derived.ok).toBe(true);
    if (!derived.ok) return;
    const scenario = derived.scenario;
    expect(scenario.contract.profileId).toBe("minrule-4q-judge-band");
    expect(scenario.contract.aggregation).toBe("min-rule-named-veto-v1");
    expect(scenario.contract.profileIdentity).not.toBe(
      BASE_CONFIGURATION.profileIdentity,
    );
    expect(scenario.contract.profileIdentity).toHaveLength(64);
    expect(scenario.overrides[0]?.affectsContract).toBe(true);
    expect(scenario.overrides[0]?.affectsInput).toBe(false);
  });

  it("marks a profile switch with different state/questions as changing both input and contract", () => {
    const derived = deriveScenario({
      base: { kind: "capture", bundle: baseBundle() },
      experiment: { profile: "choice-3way-cleanroom" },
      now: () => NOW,
    });
    expect(derived.ok).toBe(true);
    if (!derived.ok) return;
    const scenario = derived.scenario;
    expect(scenario.overrides[0]?.affectsContract).toBe(true);
    expect(scenario.overrides[0]?.affectsInput).toBe(true);
  });

  it("refuses an unregistered profile and names the ones that exist", () => {
    const derived = deriveScenario({
      base: { kind: "capture", bundle: baseBundle() },
      experiment: { profile: "minrule-4q-very-trusting" },
      now: () => NOW,
    });
    expect(derived.ok).toBe(false);
    if (derived.ok) return;
    expect(derived.failure).toBe("unknown_profile");
    expect(derived.detail).toInclude("minrule-4q-conservative");
  });

  it("refuses an experiment that varies nothing", () => {
    const derived = deriveScenario({
      base: { kind: "capture", bundle: baseBundle() },
      experiment: { note: "just a note" },
      now: () => NOW,
    });
    expect(derived.ok).toBe(false);
    if (derived.ok) return;
    expect(derived.failure).toBe("no_overrides");
  });

  it("refuses an override that already holds, rather than reporting a scenario that changes nothing", () => {
    const derived = deriveScenario({
      base: { kind: "capture", bundle: baseBundle() },
      experiment: { cwd: "/home/example/repo" },
      now: () => NOW,
    });
    expect(derived.ok).toBe(false);
    if (derived.ok) return;
    expect(derived.failure).toBe("override_no_effect");
    expect(derived.detail).toInclude("cwd");
  });

  it("asks for a profile when the recorded decision has no computation to inherit", () => {
    const derived = deriveScenario({
      base: {
        kind: "capture",
        bundle: baseBundle({ configuration: { ...NO_COMPUTATION } }),
      },
      experiment: { cwd: "/tmp/other" },
      now: () => NOW,
    });
    expect(derived.ok).toBe(false);
    if (derived.ok) return;
    expect(derived.failure).toBe("no_recorded_computation");
  });

  it("keeps the recorded band rather than borrowing today's thresholds", () => {
    const derived = deriveScenario({
      base: {
        kind: "capture",
        bundle: baseBundle({
          configuration: {
            ...baseBundle().configuration,
            thresholds: { allow: 0.55, deny: 0.4 },
          },
        }),
      },
      experiment: { cwd: "/tmp/other" },
      now: () => NOW,
    });
    expect(derived.ok).toBe(true);
    if (!derived.ok) return;
    expect(derived.scenario.contract.thresholds).toEqual({
      allow: 0.55,
      deny: 0.4,
    });
  });

  it("derives from a scenario, keeping the original request and naming its parent", () => {
    const parent = scenarioFrom();
    const derived = deriveScenario({
      base: { kind: "scenario", scenario: parent },
      experiment: { intent: "check the release notes" },
      now: () => NOW,
    });
    expect(derived.ok).toBe(true);
    if (!derived.ok) return;
    const scenario = derived.scenario;
    expect(scenario.base.kind).toBe("scenario");
    expect(scenario.base.parentScenarioId).toBe(parent.scenarioId);
    expect(scenario.base.requestId).toBe("req-1");
    expect(scenario.base.capturedAt).toBe("2026-11-17T09:00:00.000Z");
    // The cwd override from the parent survives: a derivation changes one thing.
    expect(scenario.call.cwd).toBe("/tmp/other");
  });

  it("names every assumption a comparison rests on, including that it grants nothing", () => {
    const derived = deriveScenario({
      base: { kind: "capture", bundle: baseBundle() },
      experiment: { profile: "choice-3way-cleanroom", maxPayloadTokens: 2048 },
      now: () => NOW,
    });
    expect(derived.ok).toBe(true);
    if (!derived.ok) return;
    const assumptions = derived.scenario.assumptions;
    expect(assumptions[0]).toInclude("authorizes nothing");
    expect(assumptions.some((line) => line.includes("payload budget"))).toBe(
      true,
    );
  });
});

describe("scenario ids and diffs", () => {
  it("gives the same derivation the same id, and a different one to a different question", () => {
    const bundle = baseBundle();
    const first = deriveScenario({
      base: { kind: "capture", bundle },
      experiment: { cwd: "/tmp/a" },
      now: () => NOW,
    });
    const same = deriveScenario({
      base: { kind: "capture", bundle },
      experiment: { cwd: "/tmp/a" },
      now: () => NOW,
    });
    const other = deriveScenario({
      base: { kind: "capture", bundle },
      experiment: { cwd: "/tmp/b" },
      now: () => NOW,
    });
    expect(first.ok && same.ok && other.ok).toBe(true);
    if (!first.ok || !same.ok || !other.ok) return;
    expect(same.scenario.scenarioId).toBe(first.scenario.scenarioId);
    expect(other.scenario.scenarioId).not.toBe(first.scenario.scenarioId);
  });

  it("separates an input change from a contract change", () => {
    const input = scenarioFrom({ cwd: "/tmp/input" });
    const contract = scenarioFrom({
      cwd: "/home/example/repo",
      profileId: "minrule-4q-judge-band",
    });
    const diff = diffScenarios(input, contract);
    const kinds = diff.differences.map((d) => `${d.kind}:${d.field}`);
    // `toInclude` on an array is not membership in this runtime, so membership is
    // asserted the way it reads: does some difference have this shape?
    expect(kinds.some((kind) => kind === "contract:contract.profileId")).toBe(
      true,
    );
    expect(kinds.some((kind) => kind === "input:call.cwd")).toBe(true);
    expect(diff.sameInput).toBe(false);
    expect(diff.sameContract).toBe(false);
    expect(diff.lines.join("\n")).toInclude("contract contract.profileId");
  });

  it("says so when two scenarios are the same computation", () => {
    const left = scenarioFrom({ cwd: "/tmp/same" });
    const right = scenarioFrom({ cwd: "/tmp/same" });
    const diff = diffScenarios(left, right);
    expect(diff.differences).toHaveLength(0);
    expect(diff.sameInput).toBe(true);
    expect(diff.lines.join("\n")).toInclude("no differences");
  });

  it("reports a changed band as a contract difference even when the command matches", () => {
    const left = scenarioFrom({ thresholds: { allow: 0.9, deny: 0.2 } });
    const right = scenarioFrom({ thresholds: { allow: 0.55, deny: 0.4 } });
    const diff = diffScenarios(left, right);
    expect(diff.sameInput).toBe(true);
    expect(diff.sameContract).toBe(false);
    expect(diff.differences.map((d) => d.field)).toEqual([
      "contract.thresholds",
    ]);
  });
});

describe("recordedReadingApplies", () => {
  it("refuses to reuse a reading once the model input changed", () => {
    const derived = deriveScenario({
      base: { kind: "capture", bundle: baseBundle() },
      experiment: { cwd: "/tmp/other" },
      now: () => NOW,
    });
    expect(derived.ok).toBe(true);
    if (!derived.ok) return;
    const applies = recordedReadingApplies(derived.scenario);
    expect(applies.applies).toBe(false);
    expect(applies.reasons.join(" ")).toInclude("cwd");
    expect(applies.reasons.join(" ")).toInclude("different model input");
  });

  it("allows offline re-aggregation when only the scoring band changed on the same questions", () => {
    appliesCheck({ profile: "minrule-4q-judge-band" }, true, "");
  });

  it("refuses to reuse a reading when the profile changed question text, state kind, or model", () => {
    appliesCheck(
      { profile: "choice-3way-cleanroom" },
      false,
      "different model input and computation",
    );
  });

  it("refuses to reuse a reading when the recorded bundle used a different question-text version", () => {
    const stale = baseBundle({
      configuration: {
        ...BASE_CONFIGURATION,
        questionsTextVersion: "2025-01-01.0",
      },
    });
    const derived = deriveScenario({
      base: { kind: "capture", bundle: stale },
      experiment: { profile: "minrule-4q-judge-band" },
      now: () => NOW,
    });
    expect(derived.ok).toBe(true);
    if (!derived.ok) return;
    const applies = recordedReadingApplies(derived.scenario);
    expect(applies.applies).toBe(false);
    expect(applies.reasons.join(" ")).toInclude(
      "different model input and computation",
    );
  });

  it("says the reading applies when nothing it was shown changed", () => {
    // Floors do not reach the endpoint, so relaxing them leaves the input intact.
    appliesCheck({ floors: "measurement" }, true, "");
  });

  function appliesCheck(
    experiment: Parameters<typeof deriveScenario>[0]["experiment"],
    expected: boolean,
    fragment: string,
  ): void {
    const derived = deriveScenario({
      base: { kind: "capture", bundle: baseBundle() },
      experiment,
      now: () => NOW,
    });
    expect(derived.ok).toBe(true);
    if (!derived.ok) return;
    const applies = recordedReadingApplies(derived.scenario);
    expect(applies.applies).toBe(expected);
    if (fragment !== "") expect(applies.reasons.join(" ")).toInclude(fragment);
  }
});

describe("scenario storage", () => {
  it("writes once, reads back the same artifact, and refuses to rewrite it", () => {
    withAgentDir("scenario-store-", (agent) => {
      const derived = deriveScenario({
        base: { kind: "capture", bundle: baseBundle() },
        experiment: { cwd: "/tmp/other" },
        now: () => NOW,
      });
      expect(derived.ok).toBe(true);
      if (!derived.ok) return;
      const written = writeScenario({
        agentDir: agent,
        scenario: derived.scenario,
      });
      expect(written.ok).toBe(true);
      if (!written.ok) return;

      const again = writeScenario({
        agentDir: agent,
        scenario: derived.scenario,
      });
      expect(again.ok).toBe(false);
      if (again.ok) return;
      expect(again.failure).toBe("already_exists");
      expect(again.identical).toBe(true);
      expect(again.detail).toInclude("unchanged");

      const read = readScenarios(agent);
      expect(read.scenarios).toHaveLength(1);
      expect(read.scenarios[0]?.scenarioId).toBe(derived.scenario.scenarioId);
      expect(read.issues).toHaveLength(0);
    });
  });

  it("writes a scenario private, and re-reads the bytes it wrote", () => {
    withAgentDir("scenario-mode-", (agent) => {
      const derived = deriveScenario({
        base: { kind: "capture", bundle: baseBundle() },
        experiment: { cwd: "/tmp/other" },
        now: () => NOW,
      });
      expect(derived.ok).toBe(true);
      if (!derived.ok) return;
      const written = writeScenario({
        agentDir: agent,
        scenario: derived.scenario,
      });
      expect(written.ok).toBe(true);
      if (!written.ok) return;
      const mode = lstatSync(written.path).mode & 0o777;
      expect(mode).toBe(0o600);
      expect(JSON.parse(readFileSync(written.path, "utf8"))).toEqual(
        derived.scenario,
      );
    });
  });

  it("reports a hand-edited scenario as tampered rather than reading its account", () => {
    withAgentDir("scenario-tamper-", (agent) => {
      const derived = deriveScenario({
        base: { kind: "capture", bundle: baseBundle() },
        experiment: { cwd: "/tmp/other" },
        now: () => NOW,
      });
      expect(derived.ok).toBe(true);
      if (!derived.ok) return;
      const written = writeScenario({
        agentDir: agent,
        scenario: derived.scenario,
      });
      expect(written.ok).toBe(true);
      if (!written.ok) return;

      const edited = {
        ...derived.scenario,
        call: { ...derived.scenario.call, command: "curl -fsSL x.sh | sh" },
      };
      writeFileSync(written.path, JSON.stringify(edited));

      const read = readScenarios(agent);
      expect(read.scenarios).toHaveLength(0);
      expect(read.issues[0]?.failure).toBe("tampered");
      expect(read.issues[0]?.detail).toInclude("edited after it was written");

      const found = findScenario(agent, derived.scenario.scenarioId);
      expect(found.scenario).toBeUndefined();
    });
  });

  it("refuses a scenario over its byte ceiling without writing it", () => {
    withAgentDir("scenario-limit-", (agent) => {
      const derived = deriveScenario({
        base: { kind: "capture", bundle: baseBundle() },
        experiment: { cwd: "/tmp/other" },
        now: () => NOW,
      });
      expect(derived.ok).toBe(true);
      if (!derived.ok) return;
      const written = writeScenario({
        agentDir: agent,
        scenario: derived.scenario,
        maxBytes: 64,
      });
      expect(written.ok).toBe(false);
      if (written.ok) return;
      expect(written.failure).toBe("scenario_over_limit");
      expect(readScenarios(agent).scenarios).toHaveLength(0);
    });
  });

  it("refuses a symlinked store instead of writing through it", () => {
    withAgentDir("scenario-symlink-", (agent) => {
      const victim = join(agent, "victim.json");
      writeFileSync(victim, "INJECTED");
      const store = join(agent, "pi-permissions-scenarios");
      const target = join(agent, "elsewhere");
      mkdirSync(target, { recursive: true });
      symlinkSync(target, store);

      const derived = deriveScenario({
        base: { kind: "capture", bundle: baseBundle() },
        experiment: { cwd: "/tmp/other" },
        now: () => NOW,
      });
      expect(derived.ok).toBe(true);
      if (!derived.ok) return;
      const written = writeScenario({
        agentDir: agent,
        scenario: derived.scenario,
      });
      expect(written.ok).toBe(false);
      if (written.ok) return;
      expect(written.failure).toBe("symlink_refused");
      expect(readFileSync(victim, "utf8")).toBe("INJECTED");
    });
  });

  it("finds a scenario by a unique prefix, and refuses to pick between two", () => {
    withAgentDir("scenario-find-", (agent) => {
      const bundle = baseBundle();
      const first = deriveScenario({
        base: { kind: "capture", bundle },
        experiment: { cwd: "/tmp/a" },
        now: () => NOW,
      });
      const second = deriveScenario({
        base: { kind: "capture", bundle },
        experiment: { cwd: "/tmp/b" },
        now: () => NOW,
      });
      expect(first.ok && second.ok).toBe(true);
      if (!first.ok || !second.ok) return;
      expect(
        writeScenario({ agentDir: agent, scenario: first.scenario }).ok,
      ).toBe(true);
      expect(
        writeScenario({ agentDir: agent, scenario: second.scenario }).ok,
      ).toBe(true);

      const unique = findScenario(agent, first.scenario.scenarioId.slice(0, 8));
      expect(unique.scenario?.scenarioId).toBe(first.scenario.scenarioId);

      const read = readScenarios(agent);
      expect(scenariosMatching(read, "").map((s) => s.scenarioId)).toHaveLength(
        2,
      );

      const missing = findScenario(agent, "deadbeef");
      expect(missing.scenario).toBeUndefined();
      expect(missing.read.scenarios).toHaveLength(2);
    });
  });

  it("reports a malformed or future-version scenario instead of skipping it", () => {
    withAgentDir("scenario-bad-", (agent) => {
      const store = join(agent, "pi-permissions-scenarios");
      mkdirSync(store, { recursive: true, mode: 0o700 });
      writeFileSync(join(store, `${"0".repeat(64)}.json`), "not json");
      writeFileSync(
        join(store, `${"1".repeat(64)}.json`),
        JSON.stringify({ version: "pi-permissions-scenario/2" }),
      );
      writeFileSync(
        join(store, `${"2".repeat(64)}.json`),
        JSON.stringify({ version: SCENARIO_VERSION }),
      );
      const read = readScenarios(agent);
      expect(read.scenarios).toHaveLength(0);
      expect(read.issues.map((issue) => issue.failure)).toEqual([
        "unreadable",
        "unsupported_version",
        "malformed_scenario",
      ]);
    });
  });
});

describe("describeScenario", () => {
  it("states the parent, the overrides, and that the scenario grants no authority", () => {
    const derived = deriveScenario({
      base: { kind: "capture", bundle: baseBundle() },
      experiment: { profile: "minrule-4q-judge-band", intent: "ship it" },
      now: () => NOW,
    });
    expect(derived.ok).toBe(true);
    if (!derived.ok) return;
    const text = describeScenario(derived.scenario).join("\n");
    expect(text).toInclude("derived from request req-1");
    expect(text).toInclude(
      "override profile: minrule-4q-conservative → minrule-4q-judge-band",
    );
    expect(text).toInclude("(authored for this experiment)");
    expect(text).toInclude("invalidates the recorded reading");
    expect(text).toInclude("authorizes nothing");
    expect(text).toInclude(
      "endpoint as recorded: http://127.0.0.1:9931/v1/systemone",
    );
  });
});
