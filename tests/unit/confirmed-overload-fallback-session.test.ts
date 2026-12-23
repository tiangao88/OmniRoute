import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type {
  AttemptLoopDeps,
  AttemptLoopState,
} from "../../open-sse/services/combo/attemptLoopTypes.ts";
import type { ComboLike, ResolvedComboTarget } from "../../open-sse/services/combo/types.ts";

const TEST_DATA_DIR = fs.mkdtempSync(
  path.join(os.tmpdir(), "omniroute-confirmed-overload-session-")
);
process.env.DATA_DIR = TEST_DATA_DIR;

const core = await import("../../src/lib/db/core.ts");
const { getLastSessionModelUsage, recordSessionModelUsage } =
  await import("../../src/lib/db/contextHandoffs.ts");
const { isConfirmedOverloadBackupLeg, observeConfirmedOverload, runConfirmedOverloadFallback } =
  await import("../../open-sse/utils/confirmedOverloadFallback.ts");
const { createComboContext } = await import("../../open-sse/services/combo/context.ts");
const { phaseComboSetup } = await import("../../open-sse/services/combo/comboSetup.ts");
const { executeTargetAttempt } =
  await import("../../open-sse/services/combo/executeTargetAttempt.ts");

test.after(async () => {
  // executeTargetAttempt fires a best-effort completion webhook. Its handler
  // dynamically imports the queue module; preload it and let that microtask
  // chain settle before removing the temporary data directory.
  await import("../../src/lib/webhooks/webhookQueue.ts");
  await new Promise<void>((resolve) => setImmediate(resolve));
  core.resetDbInstance();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

const log = { info() {}, warn() {}, debug() {}, error() {} };
const primary = { kind: "model", model: "example/model-a", connectionId: "connection-a" };
const backup = { kind: "model", model: "example/model-b", connectionId: "connection-b" };
const overload = { error: { code: 503, metadata: { error_type: "provider_overloaded" } } };

function plan(overrides: Partial<ComboLike> = {}): ComboLike {
  return {
    name: "example-combo",
    strategy: "priority",
    models: [primary, backup],
    config: { fallbackOnlyOnConfirmedOverload: true },
    ...overrides,
  };
}

test("isolated overload legs keep session scope but skip the stored context-cache pin", async () => {
  const comboName = "pin-combo";
  recordSessionModelUsage(
    "anon:pin-session",
    comboName,
    primary.model,
    "example",
    primary.connectionId
  );
  const combo = plan({ name: comboName, context_cache_protection: true });

  const baselineCtx = createComboContext({
    body: { model: comboName, messages: [{ role: "user", content: "hi" }], stream: true },
    combo,
    relayOptions: { sessionId: "pin-session", apiKeyId: null },
    log,
  });
  const baseline = phaseComboSetup(baselineCtx);
  assert.equal(baseline.pinnedModel, primary.model);
  assert.equal(baselineCtx.body.model, primary.model);

  const seen: Array<{ backup: boolean; pinned: string | null; bodyModel: unknown }> = [];
  const response = await runConfirmedOverloadFallback(combo, async (leg) => {
    const ctx = createComboContext({
      body: { model: comboName, messages: [{ role: "user", content: "hi" }], stream: true },
      combo: leg,
      relayOptions: { sessionId: "pin-session", apiKeyId: null },
      log,
    });
    const setup = phaseComboSetup(ctx);
    seen.push({
      backup: isConfirmedOverloadBackupLeg(),
      pinned: setup.pinnedModel,
      bodyModel: ctx.body.model,
    });
    if (!isConfirmedOverloadBackupLeg()) {
      return observeConfirmedOverload(async () => Response.json(overload, { status: 503 }));
    }
    return new Response("backup ok");
  });

  assert.equal(await response.text(), "backup ok");
  assert.deepEqual(
    seen.map((entry) => entry.pinned),
    [null, null]
  );
  assert.deepEqual(
    seen.map((entry) => entry.backup),
    [false, true]
  );
  assert.deepEqual(
    seen.map((entry) => entry.bodyModel),
    [comboName, comboName]
  );
});

function emptyState(target: ResolvedComboTarget): AttemptLoopState {
  return {
    orderedTargets: [target],
    fallbackCount: 0,
    deadlineFailures: 0,
    recordedAttempts: 0,
    comboErrors: [],
    lastError: null,
    lastStatus: null,
    earliestRetryAfter: null,
    comboExpired: false,
    exhaustedProviders: new Set(),
    exhaustedConnections: new Set(),
    transientRateLimitedProviders: new Set(),
    abortControllers: new Map([[0, new AbortController()]]),
    dispatchedTargets: new Set(),
    targetFailureTrust: new Map(),
    comboAttemptOrder: [],
    skippedForCircuitOpen: false,
    earliestCircuitOpenRetryMs: 0,
    globalAttempts: 0,
    observedFailure: false,
    allObservedFailuresQuota: true,
    observeFailure() {},
  };
}

function baseDeps(overrides: Partial<AttemptLoopDeps>): AttemptLoopDeps {
  return {
    strategy: "priority",
    combo: { name: "example-combo", models: [] },
    config: {},
    log,
    settings: null,
    resilienceSettings: {
      providerCooldown: { enabled: false },
    } as AttemptLoopDeps["resilienceSettings"],
    sticky: { targets: [], messageHash: null, stuck: false },
    effectiveSessionId: null,
    preScreenMap: new Map(),
    quotaCutoffResetWindowConfig: {} as AttemptLoopDeps["quotaCutoffResetWindowConfig"],
    maxRetries: 0,
    traceInvocationId: "inv-overload-handoff",
    clientRequestedStream: false,
    handleSingleModelWithTimeout: async () => new Response("unused"),
    body: { model: "example-combo", messages: [{ role: "user", content: "hi" }] },
    startTime: Date.now(),
    releaseStickyPinOnFailure() {},
    clearStaleLKGP() {},
    ...overrides,
  };
}

test("the isolated backup leg keeps the original messages and only records session usage", async () => {
  const comboName = "handoff-combo";
  const modelA = "example/model-a";
  const modelB = "example/model-b";
  recordSessionModelUsage("anon:handoff-session", comboName, modelA, "example", "connection-a");
  const combo = plan({ name: comboName });
  const target: ResolvedComboTarget = {
    kind: "model",
    stepId: "s1",
    executionKey: "ek-backup",
    modelStr: modelB,
    provider: "example",
    providerId: null,
    connectionId: "connection-b",
    weight: 1,
    label: null,
  };
  let capturedBody: Record<string, unknown> | null = null;
  const deps = baseDeps({
    relayOptions: { sessionId: "handoff-session", apiKeyId: null },
    universalHandoffConfig: {
      enabled: true,
      trigger: "on-switch",
      providerAllowlist: [],
      maxMessagesForSummary: 30,
      handoffModel: "",
      ttlMinutes: 300,
      preserveSystemPrompt: true,
    },
    handleSingleModelWithTimeout: async (body: Record<string, unknown>) => {
      capturedBody = body;
      return Response.json({ choices: [{ message: { role: "assistant", content: "ok" } }] });
    },
  });

  const response = await runConfirmedOverloadFallback(combo, async (leg) => {
    if (!isConfirmedOverloadBackupLeg()) {
      return observeConfirmedOverload(async () => Response.json(overload, { status: 503 }));
    }
    const result = await executeTargetAttempt({
      index: 0,
      state: emptyState(target),
      deps: { ...deps, combo: leg },
      targetForAttempt: target,
      profile: {},
      protectedPriorityTarget: false,
    });
    return result?.response ?? new Response("missing backup response", { status: 500 });
  });

  assert.equal(response.status, 200);
  assert.ok(capturedBody, "the backup target must be dispatched");
  const messages = (capturedBody as { messages?: unknown[] }).messages;
  assert.equal(messages?.length, 1);
  assert.equal((messages?.[0] as { content?: string }).content, "hi");
  assert.equal(getLastSessionModelUsage("anon:handoff-session", comboName)?.modelStr, modelB);
});
