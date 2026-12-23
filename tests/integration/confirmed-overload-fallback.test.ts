import test from "node:test";
import assert from "node:assert/strict";
import { createChatPipelineHarness } from "./_chatPipelineHarness.ts";

const harness = await createChatPipelineHarness("confirmed-overload-fallback");
const {
  BaseExecutor,
  buildClaudeResponse,
  buildRequest,
  combosDb,
  handleChat,
  reasoningRulesDb,
  resetStorage,
  seedConnection,
  settingsDb,
} = harness;

test.beforeEach(async () => {
  BaseExecutor.RETRY_CONFIG.delayMs = 0;
  await resetStorage();
});

test.afterEach(async () => {
  BaseExecutor.RETRY_CONFIG.delayMs = harness.originalRetryDelayMs;
  await resetStorage();
});

test.after(async () => {
  await harness.cleanup();
});

test("a reasoning-filtered covered plan re-enables global fallback", async () => {
  await seedConnection("openai", { apiKey: "sk-openai-overload-reasoning" });
  await seedConnection("claude", { apiKey: "sk-claude-overload-fallback" });
  const combo = (await combosDb.createCombo({
    name: "overload-reasoning-combo",
    strategy: "priority",
    config: { fallbackOnlyOnConfirmedOverload: true, maxRetries: 0, retryDelayMs: 0 },
    models: [
      { provider: "openai", model: "gpt-4o" },
      { provider: "openai", model: "gpt-4.1-mini" },
    ],
  })) as { id?: unknown; models?: Array<{ kind?: unknown; model?: unknown }> };
  assert.deepEqual(
    combo.models?.map((step) => ({ kind: step.kind, model: step.model })),
    [
      { kind: "model", model: "openai/gpt-4o" },
      { kind: "model", model: "openai/gpt-4.1-mini" },
    ]
  );
  await reasoningRulesDb.createReasoningRoutingRule({
    name: "Force high reasoning through the overload combo",
    description: "",
    scope: "global",
    apiKeyId: null,
    comboId: null,
    connectionId: null,
    modelPattern: "openai/gpt-4o-mini",
    sourceEffort: "missing",
    requestTags: [],
    tagMatchMode: "any",
    effortMode: "force",
    targetEffort: "high",
    targetKind: "combo",
    targetModel: null,
    targetComboId: String(combo.id),
    budgetAction: "preserve",
    budgetTokens: null,
    priority: 1,
    enabled: true,
  });
  await settingsDb.updateSettings({ globalFallbackModel: "claude/claude-sonnet-4.6" });

  const attempts: string[] = [];
  globalThis.fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as { model?: unknown };
    const target = String(body.model ?? "");
    attempts.push(target);
    if (target === "gpt-4.1-mini") {
      return Response.json(
        { error: { message: "Endpoint unavailable", type: "server_error" } },
        { status: 502 }
      );
    }
    return buildClaudeResponse("Fallback answered");
  };

  const response = await handleChat(
    buildRequest({
      body: {
        model: "openai/gpt-4o-mini",
        stream: false,
        messages: [{ role: "user", content: "Use the surviving target then global fallback" }],
      },
    })
  );
  await response.text();

  assert.deepEqual(attempts, ["gpt-4.1-mini", "claude-sonnet-4.6"]);
  assert.equal(response.status, 200);
});
