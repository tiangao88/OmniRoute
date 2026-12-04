import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

const directory = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-analytics-endpoints-"));
process.env.DATA_DIR = directory;
process.env.API_KEY_SECRET = "fixture-only-api-key-secret";
process.env.JWT_SECRET = "fixture-only-jwt-secret";
process.env.INITIAL_PASSWORD = "fixture-only-operator-password";
process.env.DISABLE_SQLITE_AUTO_BACKUP = "true";
process.env.OMNIROUTE_DISABLE_BACKGROUND_SERVICES = "true";
process.env.OMNIROUTE_ANALYTICS_CACHE_TTL_MS = "0";

const { getDbInstance, resetDbInstance } = await import("@/lib/db/core");
const { createAccessToken } = await import("@/lib/db/accessTokens");
const { updatePricing } = await import("@/lib/db/settings");
const { getUserDatabaseSettings, updateDatabaseSettings } =
  await import("@/lib/db/databaseSettings");
const { clearAnalyticsResponseCache } = await import("@/lib/usage/analyticsResponseCache");
const { GET } = await import("@/app/api/usage/analytics/route");

const reader = createAccessToken({ name: "Fixture analytics reader", scope: "read" }).secret;
const end = Date.now();
const start = end - 7_200_000;
const stamp = (value: number) => new Date(value).toISOString();
const query = { startDate: stamp(start), endDate: stamp(end), timeZone: "Europe/Paris" };

function read(params: Record<string, string>, credential: string | null = reader) {
  const url = "https://gateway.example.invalid/api/usage/analytics?" + new URLSearchParams(params);
  return GET(
    new Request(url, { headers: credential ? { Authorization: "Bearer " + credential } : {} })
  );
}

function add(
  endpoint: string | null,
  timestamp: number,
  key: string,
  options: {
    provider?: string;
    model?: string;
    cost?: number | null;
    input?: number;
    output?: number;
    cached?: number;
    success?: number;
  } = {}
) {
  getDbInstance()
    .prepare(
      `INSERT INTO usage_history
      (provider, model, api_key_id, api_key_name, tokens_input, tokens_output,
       tokens_cache_read, success, latency_ms, timestamp, endpoint, calculated_cost_usd)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)`
    )
    .run(
      options.provider ?? "example-provider",
      options.model ?? "example-model",
      key,
      key + "-label",
      options.input ?? 30,
      options.output ?? 10,
      options.cached ?? 0,
      options.success ?? 1,
      stamp(timestamp),
      endpoint,
      options.cost === undefined ? 0.125 : options.cost
    );
}

test.beforeEach(() => {
  clearAnalyticsResponseCache();
  getDbInstance().exec("DELETE FROM usage_history; DELETE FROM daily_usage_summary;");
});

test.after(() => {
  clearAnalyticsResponseCache();
  resetDbInstance();
  fs.rmSync(directory, { recursive: true, force: true });
});

test("the opt-in split is additive and uses the same dates, key filters and authoritative totals", async () => {
  add("chat/completions", start, "included");
  add("/v1/embeddings", end, "included", { input: 20, output: 0, cost: 0.0625 });
  add("ocr", end, "included", { model: "example-ocr", input: 0, output: 0, cost: 0.5 });
  add("/v1/responses", start - 1, "included", { cost: 8 });
  add("/v1/rerank", end + 1, "included", { cost: 8 });
  add("/v1/audio/speech", start + 1, "excluded", { cost: 8 });
  const params = { ...query, apiKeyIds: "included" };
  const baseline = await read(params);
  const candidate = await read({ ...params, includeRequestEndpointUsage: "true" });
  assert.equal(baseline.status, 200);
  assert.equal(candidate.status, 200);
  const { requestEndpointUsage, ...rest } = await candidate.json();
  assert.deepEqual(rest, await baseline.json());
  assert.deepEqual(requestEndpointUsage, {
    version: 1,
    rows: [
      {
        endpoint: "/v1/chat/completions",
        provider: "example-provider",
        rawModel: "example-model",
        requests: 1,
        totalTokens: 40,
        cost: 0.125,
        successfulRequests: 1,
      },
      {
        endpoint: "/v1/embeddings",
        provider: "example-provider",
        rawModel: "example-model",
        requests: 1,
        totalTokens: 20,
        cost: 0.0625,
        successfulRequests: 1,
      },
      {
        endpoint: "/v1/ocr",
        provider: "example-provider",
        rawModel: "example-ocr",
        requests: 1,
        totalTokens: 0,
        cost: 0.5,
        successfulRequests: 1,
      },
    ],
  });
  assert.equal(rest.summary.totalCost, 0.6875);
  assert.equal(rest.summary.totalRequests, 3);
  assert.equal(rest.summary.totalTokens, 60);
});

test("the read token is sufficient but absent or invalid credentials cannot access the split", async () => {
  const params = { ...query, includeRequestEndpointUsage: "true" };
  for (const token of [null, "oma_live_invalid-fixture"]) {
    const response = await read(params, token);
    assert.ok(response.status === 401 || response.status === 403);
    assert.equal((await response.json()).requestEndpointUsage, undefined);
  }
  const response = await read(params);
  assert.equal(response.status, 200);
  assert.deepEqual((await response.json()).requestEndpointUsage, { version: 1, rows: [] });
  const otherView = await read({ ...params, view: "apiKeys" });
  assert.equal(otherView.status, 200);
  assert.equal((await otherView.json()).requestEndpointUsage, undefined);
});

test("legacy and unreviewed route labels stay unknown without returning raw paths", async () => {
  add(null, start, "included", { cost: 0, success: 0 });
  add("/v1/chat/completions?opaque=fixture-private-value", end, "included");
  add("/v1/not-a-reviewed-endpoint", start + 1, "included");
  const response = await read({ ...query, includeRequestEndpointUsage: "true" });
  const body = await response.text();
  assert.equal(response.status, 200);
  assert.doesNotMatch(body, /fixture-private-value|not-a-reviewed-endpoint/);
  assert.deepEqual(JSON.parse(body).requestEndpointUsage.rows, [
    {
      endpoint: null,
      provider: "example-provider",
      rawModel: "example-model",
      requests: 3,
      totalTokens: 120,
      cost: 0.25,
      successfulRequests: 2,
    },
  ]);
});

test("an older UTC summary keeps its cost but does not claim endpoint or success evidence", async () => {
  updateDatabaseSettings({
    retention: { ...getUserDatabaseSettings().retention, usageHistory: 30 },
  });
  const archived = end - 60 * 86400_000;
  getDbInstance()
    .prepare(
      `INSERT INTO daily_usage_summary
      (date, provider, model, total_requests, total_input_tokens, total_output_tokens, total_cost)
     VALUES (?, 'archive-provider', 'archive-model', 5, 95, 10, 0.75)`
    )
    .run(stamp(archived).slice(0, 10));
  add("/v1/rerank", end, "included", { model: "new-model" });
  const params = {
    startDate: stamp(archived),
    endDate: stamp(end),
    includeRequestEndpointUsage: "true",
  };
  const utc = await (await read({ ...params, timeZone: "UTC" })).json();
  assert.equal(utc.summary.totalRequests, 6);
  assert.equal(utc.summary.totalCost, 0.875);
  assert.deepEqual(
    utc.requestEndpointUsage.rows.find(
      (row: { rawModel: string }) => row.rawModel === "archive-model"
    ),
    {
      endpoint: null,
      provider: "archive-provider",
      rawModel: "archive-model",
      requests: 5,
      totalTokens: 105,
      cost: 0.75,
      successfulRequests: null,
    }
  );
  const paris = await (await read({ ...params, timeZone: "Europe/Paris" })).json();
  assert.equal(paris.reporting.summarizedHistoryExcluded, true);
  assert.equal(paris.summary.totalRequests, 1);
  assert.equal(paris.requestEndpointUsage.rows.length, 1);
});

test("endpoint rows follow both existing flat-rate cost modes", async () => {
  await updatePricing({ claude: { "example-model": { input: 2, output: 4 } } });
  add("/v1/messages", start, "included", {
    provider: "claude",
    cost: null,
    input: 1_000_000,
    output: 500_000,
  });
  for (const estimates of ["false", "true"]) {
    const response = await read({
      ...query,
      includeFlatRateEstimates: estimates,
      includeRequestEndpointUsage: "true",
    });
    const body = await response.json();
    assert.equal(response.status, 200);
    assert.equal(body.summary.totalCost, estimates === "true" ? 4 : 0);
    assert.equal(body.requestEndpointUsage.rows[0].cost, body.summary.totalCost);
  }
});

test("non-additive cache pricing falls back only for the affected cohort", async () => {
  await updatePricing({ openai: { "example-cached-model": { input: 1, output: 0, cached: 0.1 } } });
  const cached = {
    provider: "openai",
    model: "example-cached-model",
    input: 500,
    output: 0,
    cost: null,
  };
  add("/v1/chat/completions", end, "included", { ...cached, cached: 750 });
  add("/v1/embeddings", end, "included", cached);
  add("/v1/ocr", end, "included", { model: "independent-ocr", input: 0, output: 0, cost: 0.25 });
  const response = await read({ ...query, includeRequestEndpointUsage: "true" });
  assert.equal(response.status, 200);
  const { summary, requestEndpointUsage } = await response.json();
  assert.equal(summary.totalCost, 0.250325);
  assert.deepEqual(requestEndpointUsage.rows, [
    {
      endpoint: "/v1/ocr",
      provider: "example-provider",
      rawModel: "independent-ocr",
      requests: 1,
      totalTokens: 0,
      cost: 0.25,
      successfulRequests: 1,
    },
    {
      endpoint: null,
      provider: "openai",
      rawModel: "example-cached-model",
      requests: 2,
      totalTokens: 1_000,
      cost: 0.000325,
      successfulRequests: 2,
    },
  ]);
});
