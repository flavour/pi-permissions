import { randomUUID } from "node:crypto";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  getAgentDir,
  isToolCallEventType,
  VERSION,
} from "@earendil-works/pi-coding-agent";
import { createModelConsultant } from "./adapter.js";
import { visible } from "./ask.js";
import {
  type CaptureBundle,
  type CaptureIssue,
  writeCapture,
} from "./capture.js";
import { EXTENSION_ID, type LoadedConfig, loadConfig } from "./config.js";
import { Handler } from "./handler.js";
import { IntentTracker } from "./provenance.js";
import { writeRecord } from "./records.js";
import { snapshot } from "./request.js";
import { GateRuntime } from "./runtime.js";

/** Startup posture for the model, stating exactly what authority it holds. */
function modelStatusText(config: LoadedConfig): string {
  const model = config.model;
  const capture = captureStatusText(config);
  if (model.state === "ready") {
    if (model.mode === "enforce")
      return `Model ENFORCE (profile ${model.profile}): a model deny blocks, a model allow still needs your approval. This profile is PROVISIONAL — unmeasured false-allow rate. ${capture}`;
    return `Model ${model.mode} (profile ${model.profile}, proposals only: no model authority). ${capture}`;
  }
  if (model.state === "invalid")
    return `Model off: ${model.diagnostic ?? "invalid model configuration"}. ${capture}`;
  return `Model off. ${capture}`;
}

/**
 * Whether replay evidence is being recorded, in the operator's own terms.
 *
 * Capture is opt-in and can refuse, so "enabled" is not the same as "recording":
 * saying enabled with no bound would leave an operator who hit `file_limit`
 * believing evidence existed when nothing was written.
 */
function captureStatusText(config: LoadedConfig): string {
  const capture = config.capture;
  if (!capture.enabled)
    return "Evidence capture OFF (model.capture.enabled; replay unavailable).";
  if (capture.diagnostic !== undefined)
    return `Evidence capture ENABLED but COLLECTING NOTHING: ${capture.diagnostic}`;
  const bounds = capture.retention;
  return `Evidence capture ON: raw bundles in ${EXTENSION_ID}/, up to ${bounds.maxFiles} segment(s) of ${bounds.maxFileBytes} B, ${bounds.maxTotalBytes} B total ceiling, per-bundle ceiling ${bounds.maxBundleBytes} B. Contents are raw and unredacted: delete the directory to remove them.`;
}

/** The model step for one request snapshot, with that snapshot's own bounds. */
function consultant(
  config: LoadedConfig,
  runtime: GateRuntime,
  getBranch: () => string | undefined,
) {
  const status = config.model;
  const mode = status.mode === "enforce" ? "enforce" : "shadow";
  if (status.state !== "ready" || !status.config)
    return createModelConsultant(status, mode);
  const controls = runtime.controls(status.config);
  return createModelConsultant(status, mode, {
    getBranch,
    controls,
    ...(status.config.operational.dedupe ? { share: controls.share } : {}),
    configRevision: config.revision,
  });
}

/** Pi owns the final execution path. Later mutating extensions are outside this boundary. */
export default function install(pi: ExtensionAPI): void {
  const handler = new Handler();
  const intent = new IntentTracker();
  const runtime = new GateRuntime();
  let lifetime = new AbortController();
  let turnId = randomUUID();
  /**
   * The most recent capture refusal, kept so `/permissions` can say why an
   * operator who enabled `model.capture` is seeing no evidence, instead of leaving
   * them to guess whether the gate collected nothing or wrote nothing.
   */
  let captureIssue: CaptureIssue | undefined;
  let expectedInitialUserMessage = false;
  const invalidate = () => {
    lifetime.abort();
    lifetime = new AbortController();
    intent.reset();
    // In-flight model work belongs to the session/turn that is going away.
    runtime.clear();
    expectedInitialUserMessage = false;
    turnId = randomUUID();
  };
  pi.on("session_start", (_event, ctx) => {
    invalidate();
    const config = loadConfig(getAgentDir());
    const message = `pi-permissions: ACTIVE built-in bash gate; Pi ${VERSION}; mode ${ctx.mode}; config ${config.status}. ${modelStatusText(config)}. ${VERSION === "1.12.0" ? "" : "UNSUPPORTED runtime: bash blocked."}`;
    ctx.ui.setStatus("pi-permissions", message);
    if (ctx.hasUI)
      ctx.ui.notify(message, config.status === "invalid" ? "warning" : "info");
    else console.error(message);
  });
  pi.on("input", (event) => {
    lifetime.abort();
    lifetime = new AbortController();
    intent.input(
      event.text,
      event.source,
      event.streamingBehavior !== undefined,
    );
  });
  pi.on("before_agent_start", (event) => {
    intent.start(
      event.messageType === "user" ? event.prompt : undefined,
      event.messageType,
    );
    expectedInitialUserMessage = event.messageType === "user";
  });
  pi.on("message_start", (event) => {
    if (event.message.role !== "user") return;
    if (expectedInitialUserMessage) expectedInitialUserMessage = false;
    else invalidate(); // A delivered queued/extension message has no durable input provenance.
  });
  pi.on("agent_start", () => {
    turnId = randomUUID();
  });
  pi.on("agent_end", () => {
    lifetime.abort();
    lifetime = new AbortController();
    intent.end();
  });
  pi.on("session_before_switch", invalidate);
  pi.on("session_before_fork", invalidate);
  pi.on("session_before_tree", invalidate);
  pi.on("session_before_compact", invalidate);
  pi.on("session_shutdown", invalidate);

  /** Inspect live posture without reading raw records. */
  pi.registerCommand("permissions", {
    description:
      "Show pi-permissions posture: mode, profile, endpoint health, review queue, last reason",
    handler: async (_args, ctx) => {
      const config = loadConfig(getAgentDir());
      const endpoint = runtime.status();
      const lines = [
        `pi-permissions: gate ACTIVE for built-in bash; mode ${ctx.mode}; config ${config.status} (revision ${config.revision.slice(0, 12)}…).`,
        modelStatusText(config),
        config.diagnostic ??
          "Deterministic rules: exact whitelist/blacklist only; no built-in automatic grants.",
        config.config.blacklist.length + config.config.whitelist.length === 0
          ? "Rules: none configured."
          : `Rules: ${config.config.whitelist.length} whitelist, ${config.config.blacklist.length} blacklist.`,
        endpoint
          ? `Endpoint ${endpoint.origin}: circuit ${endpoint.breaker.state} (${endpoint.breaker.consecutive}/${endpoint.breaker.failures} counted failures, ${endpoint.breaker.trips} trips), in flight ${endpoint.queue.active}/${endpoint.queue.concurrency} with ${endpoint.queue.queued} queued, ${endpoint.sharedComputations} shared computation(s).`
          : "Endpoint: not contacted since load.",
        `Reviews: ${handler.pendingReviews} waiting or in dialog. Last decision: ${handler.lastDecision ?? "none this session"}.`,
      ];
      if (captureIssue !== undefined)
        lines.push(
          `Capture refused (${captureIssue.failure}): ${captureIssue.detail}. Nothing was written; the decision it came from is unaffected.`,
        );
      const message = lines.join("\n");
      if (ctx.hasUI) ctx.ui.notify(message, "info");
      else console.error(message);
    },
  });

  pi.on("tool_call", async (event, ctx) => {
    if (!isToolCallEventType("bash", event)) return;
    const block = (reason: string) => ({
      block: true,
      reason: `pi-permissions: ${reason} Do not evade this decision by rewording or wrapping the command. Explain the need to the user or request an explicit policy change.`,
    });
    try {
      const tool = pi.getAllTools().find((entry) => entry.name === "bash");
      if (VERSION !== "1.12.0")
        return block("Unsupported Pi runtime; use verified Pi 1.12.0.");
      if (
        tool?.sourceInfo.source !== "builtin" ||
        tool.sourceInfo.path !== "builtin:bash"
      )
        return block(
          "Bash is not the supported built-in tool; remove the override.",
        );
      if (
        typeof event.input.command !== "string" ||
        typeof ctx.cwd !== "string"
      )
        return block("Invalid bash request snapshot.");
      const settings = pi.getSettings();
      const prefix = settings.shellCommandPrefix ?? "";
      const shellPath = settings.shellPath;
      const request = snapshot({
        requestId: randomUUID(),
        sessionId: ctx.sessionManager.getSessionId(),
        turnId,
        toolCallId: event.toolCallId,
        command: event.input.command,
        ...(event.input.timeout === undefined
          ? {}
          : { timeout: event.input.timeout }),
        cwd: ctx.cwd,
        ...(intent.intent === undefined ? {} : { userIntent: intent.intent }),
        executionContext: {
          prefix,
          verified: prefix === "" && !shellPath,
          ...(shellPath ? { shellPath } : {}),
        },
      });
      const config = loadConfig(getAgentDir());
      if (config.status === "invalid") {
        const message =
          "pi-permissions: invalid global config; automatic rules disabled. Fix <agentDir>/extensions/pi-permissions/config.json.";
        if (ctx.hasUI) ctx.ui.notify(message, "warning");
        else console.error(message);
      }
      const signals = [lifetime.signal, ...(ctx.signal ? [ctx.signal] : [])];
      const signal = AbortSignal.any(signals);
      const valid = () => {
        const current = pi.getSettings();
        const currentTool = pi
          .getAllTools()
          .find((entry) => entry.name === "bash");
        return (
          !signal.aborted &&
          event.input.command === request.command &&
          event.input.timeout === request.timeout &&
          ctx.cwd === request.cwd &&
          event.toolCallId === request.toolCallId &&
          ctx.sessionManager.getSessionId() === request.sessionId &&
          (current.shellCommandPrefix ?? "") ===
            request.executionContext.prefix &&
          current.shellPath === request.executionContext.shellPath &&
          currentTool?.sourceInfo.source === "builtin" &&
          currentTool.sourceInfo.path === "builtin:bash"
        );
      };
      const ask = consultant(config, runtime, () => {
        const model = (ctx as { model?: { info?: { branch?: string } } }).model;
        return model?.info?.branch;
      });
      const decision = await handler.decide(request, config, {
        valid,
        mode: ctx.mode,
        hasUI: ctx.hasUI,
        signal,
        confirm: (title, message, options) =>
          ctx.ui.confirm(title, message, options),
        // Absent rather than `undefined`: `decide` reads a missing consultant as
        // "nothing to ask" and does not reach for one. Authority is decided here
        // from the resolved posture, never from what a model says about itself —
        // an enforce block that failed to resolve grants nothing.
        ...(ask === undefined
          ? {}
          : {
              model: ask,
              modelAuthority:
                config.model.state === "ready" &&
                config.model.mode === "enforce"
                  ? ("selected_profile" as const)
                  : ("none" as const),
            }),
        record: (record) => {
          if (config.config.records !== false)
            writeRecord(getAgentDir(), record);
        },
        // Evidence for replay, written beside the record and never instead of it.
        // The Handler ignores what comes back: capture grants no authority and a
        // refusal here cannot change a decision already made.
        ...(config.capture.enabled
          ? {
              capture: (bundle: CaptureBundle) => {
                const written = writeCapture({
                  agentDir: getAgentDir(),
                  retention: config.capture.retention,
                  bundle,
                });
                if (!written.ok) captureIssue = written.issue;
              },
            }
          : {}),
      });
      // Re-check the live object: this cannot protect against a later handler's mutations.
      if (!valid())
        return block(
          "Request changed or was cancelled during review; approval is invalid.",
        );
      if (decision.kind !== "allow")
        return block(
          visible(
            `${decision.reasonCode}${decision.ruleId ? ` (rule ${decision.ruleId})` : ""}: ${decision.explanation}`,
          ),
        );
      return;
    } catch {
      // No exception body: it can contain user command/config/transport secrets.
      return block(
        "Gate failure; no approval was granted. Inspect activation and private config/record directory permissions.",
      );
    }
  });
}
