import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { MockAgent, getGlobalDispatcher, setGlobalDispatcher } from "undici";

const directory = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-person-cost-fixture-"));
process.env.DATA_DIR = directory;
process.env.API_KEY_SECRET = "fixture-inference-key-secret";
process.env.JWT_SECRET = "fixture-gateway-session-secret";
process.env.DISABLE_SQLITE_AUTO_BACKUP = "true";
process.env.REQUIRE_API_KEY = "true";
process.env.RERANK_REMOTE_PROVIDER_NODES = "true";
process.env.APP_LOG_LEVEL = "error";
process.env.OMNIROUTE_DISABLE_BACKGROUND_SERVICES = "true";
const signingSecret = "synthetic-openwebui-attribution-signing-secret";
const identityHeader = "X-OpenWebUI-User-Jwt";
const userOne = "00000000-0000-4000-8000-000000000067";
const userTwo = "00000000-0000-4000-8000-000000000068";
const identityName = "Synthetic Private Display Name";
const identityEmail = "synthetic-private-name@example.invalid";
const stamp = Date.now();
const created = new Date(stamp).toISOString();
const reportEnd = stamp + 120_000;
const range = {
  view: "endUserCosts",
  startDate: new Date(reportEnd - 3_600_000 + 1).toISOString(),
  endDate: new Date(reportEnd).toISOString(),
  timeZone: "Europe/Paris",
};

const originalFetch = globalThis.fetch;
const originalDispatcher = getGlobalDispatcher();
const dispatcher = new MockAgent();
dispatcher.disableNetConnect();
setGlobalDispatcher(dispatcher);
const network = new Map<string, () => Response>();
const dispatched: string[] = [];
let socketAttempts = 0;
const sockets = test.mock.method(net.Socket.prototype, "connect", () => {
  socketAttempts++;
  throw new Error("Sockets are forbidden in this offline fixture");
});
const mockFetch: typeof fetch = async (target, options) => {
  const url = target instanceof Request ? target.url : String(target);
  const headers = new Headers(
    options?.headers || (target instanceof Request ? target.headers : undefined)
  );
  assert.ok(![...headers.keys()].some((header) => header.startsWith("x-openwebui-user-")));
  const body = typeof options?.body === "string" ? options.body : "";
  assert.ok(!body.includes(identityName) && !body.includes(identityEmail));
  const mock = network.get(url);
  assert.ok(mock, "unexpected outbound request blocked by fixture");
  dispatched.push(url);
  return mock();
};
globalThis.fetch = mockFetch;

const { getDbInstance, resetDbInstance } = await import("@/lib/db/core");
const { runMigrations } = await import("@/lib/db/migrationRunner");
const { createApiKey, resetApiKeyState, updateApiKeyPermissions } =
  await import("@/lib/db/apiKeys");
const { createAccessToken } = await import("@/lib/db/accessTokens");
const { createProviderConnection } = await import("@/lib/db/providers");
const { createProviderNode } = await import("@/lib/db/providers/nodes");
const { updatePricing } = await import("@/lib/db/settings");
const { waitForCallLogSaves } = await import("@/lib/usage/callLogs");
const { saveRequestUsage } = await import("@/lib/usage/usageHistory");
const { admitOpenWebUiUsageKey, withOpenWebUiUsageActor, verifyOpenWebUiUsageSubject } =
  await import("@/lib/usage/openWebUiUsageActor");
const chat = (await import("@/app/api/v1/chat/completions/route")).POST;
const rerank = (await import("@/app/api/v1/rerank/route")).POST;
const embeddings = (await import("@/app/api/v1/embeddings/route")).POST;
const speech = (await import("@/app/api/v1/audio/speech/route")).POST;
const ocr = (await import("@/app/api/v1/ocr/route")).POST;
const generate = (await import("@/app/api/v1/images/generations/route")).POST;
const edit = (await import("@/app/api/v1/images/edits/route")).POST;
const { GET: report } = await import("@/app/api/usage/analytics/route");
const { runWithDirectFetchContext } = await import("@omniroute/open-sse/utils/proxyFetch.ts");
globalThis.fetch = mockFetch;

type Key = Awaited<ReturnType<typeof createApiKey>>;
const fixtures = [
  "Chat and rerank",
  "Embeddings and audio",
  "OCR",
  "Image generation",
  "Image edit",
];
const allowed = await Promise.all(fixtures.map((name) => createApiKey(name, "synthetic-gateway")));
const [modelKey, mediaKey, ocrKey, generationKey, editKey] = allowed;
const outside = await createApiKey("Out of scope", "synthetic-gateway");
const reader = createAccessToken({ name: "Synthetic only reporter", scope: "read" });
const otherReader = createAccessToken({ name: "Unexpected reader", scope: "read" });
process.env.OPENWEBUI_USAGE_SIGNING_SECRET = signingSecret;
process.env.OPENWEBUI_USAGE_API_KEY_IDS = allowed.map((key) => key.id).join(",");
process.env.OPENWEBUI_USAGE_REPORTING_TOKEN_ID = reader.record.id;

test.after(async () => {
  await waitForCallLogSaves(10_000);
  globalThis.fetch = originalFetch;
  setGlobalDispatcher(originalDispatcher);
  await dispatcher.close();
  resetApiKeyState();
  resetDbInstance();
  // This directory is owned by this test, not the gateway's data directory.
  fs.rmSync(directory, { recursive: true, force: true });
  sockets.mock.restore();
  assert.equal(socketAttempts, 0);
});

function sign(userId: string, claims: Record<string, unknown> = {}, secret = signingSecret) {
  const current = Math.floor(Date.now() / 1000);
  const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
  const body = Buffer.from(
    JSON.stringify({
      iss: "open-webui",
      sub: userId,
      iat: current,
      exp: current + 300,
      name: identityName,
      email: identityEmail,
      role: "admin",
      ...claims,
    })
  ).toString("base64url");
  const tag = createHmac("sha256", secret)
    .update(header + "." + body)
    .digest("base64url");
  return [header, body, tag].join(".");
}

function request(endpoint: string, key: Key, subject: string | null, body: unknown) {
  return new Request("http://localhost/api/v1/" + endpoint, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: "Bearer " + key.key,
      ...(subject === null ? {} : { [identityHeader]: subject }),
      "X-OpenWebUI-User-Name": identityName,
      "X-OpenWebUI-User-Email": identityEmail,
      "X-OpenWebUI-User-Id": "unsigned-wrong-account",
    },
    body: JSON.stringify(body),
  });
}

function near(actual: number, expected: number) {
  assert.ok(Math.abs(actual - expected) < 1e-10, "expected " + expected + ", got " + actual);
}

async function success(response: Response) {
  assert.equal(response.status, 200, response.status === 200 ? undefined : await response.text());
  return response.arrayBuffer();
}

function reportingRequest(secret: string | null, extra = {}) {
  return new Request(
    "http://localhost/api/usage/analytics?" + new URLSearchParams({ ...range, ...extra }),
    {
      headers: secret ? { Authorization: "Bearer " + secret } : {},
    }
  );
}

function dbRows() {
  return getDbInstance()
    .prepare<{
      api_key_id: string;
      end_user_id: string | null;
      endpoint: string;
      calculated_cost_usd: number | null;
      provider_cost_usd: number | null;
    }>(
      "SELECT api_key_id,end_user_id,endpoint,calculated_cost_usd,provider_cost_usd FROM usage_history ORDER BY id"
    )
    .all();
}

function chatBody(stream: boolean) {
  return {
    model: "openai/gpt-4o-mini",
    messages: [{ role: "user", content: stream ? "Stream fixture" : "Nonstream fixture" }],
    stream,
  };
}
const ocrBody = {
  model: "mistral/mistral-ocr-4-1",
  document: { type: "document_url", document_url: "https://example.invalid/synthetic.pdf" },
};
const rerankBody = {
  model: "eu-openrouter/cohere/rerank-v3.5",
  query: "Test",
  documents: ["Test example", "Other"],
};
const editModel = "krea/k3-edit";
const referencePng =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a7x0AAAAASUVORK5CYII=";

test("valid assertion is an account ID only; expired, forged, wrong issuer and overlong claims are refused", () => {
  const t = Math.floor(stamp / 1000);
  assert.equal(verifyOpenWebUiUsageSubject(sign(userOne), signingSecret), userOne);
  for (const token of [
    sign(userOne, {}, "outside-secret"),
    sign(userOne, { iss: "other-gateway" }),
    sign(userOne, { iat: t - 60, exp: t - 1 }),
    sign(userOne, { exp: t + 450 }),
    sign(userOne, { iat: t + 60, exp: t + 80 }),
    sign(identityEmail),
    sign(userOne, { name: "a".repeat(4_096) }),
    sign(userOne) + "," + sign(userOne),
  ])
    assert.equal(verifyOpenWebUiUsageSubject(token, signingSecret, stamp), null);
});

test("real gateway routes, SQLite usage and the scoped report cover all five shared-key profiles offline", (t) =>
  runWithDirectFetchContext(async () => {
    for (const provider of ["openai", "mistral", "openrouter"]) {
      await createProviderConnection({
        provider,
        name: "Synthetic provider",
        authType: "apikey",
        apiKey: "fixture-upstream-key",
        isActive: true,
        testStatus: "active",
      });
    }
    const euBase = "https://eu.openrouter.ai/api/v1";
    const eu = await createProviderNode({
      type: "openai-compatible-chat",
      apiType: "chat",
      name: "Synthetic EU provider",
      prefix: "eu-openrouter",
      baseUrl: euBase,
    });
    await createProviderConnection({
      provider: eu.id,
      name: "Synthetic EU",
      authType: "apikey",
      apiKey: "fixture-eu-upstream-key",
      isActive: true,
      testStatus: "active",
      providerSpecificData: { prefix: "eu-openrouter", baseUrl: euBase },
    });
    await updateApiKeyPermissions(ocrKey.id, { noLog: true });
    await updatePricing({
      openai: {
        "gpt-4o-mini": { input: 2, output: 5 },
        "tts-1": { input_cost_per_character: 0.00001 },
        "gpt-image-2": { input: 5, output: 40 },
      },
      mistral: { "mistral-ocr-4-1": { ocr_cost_per_page: 0.004 } },
      openrouter: { [editModel]: { input: 0, output: 0, output_cost_per_image: 0.02 } },
      "eu-openrouter": { "mistralai/mistral-embed-2312": { input: 0.11, output: 0 } },
    });
    let streaming = false;
    const usage = { prompt_tokens: 100, completion_tokens: 40, total_tokens: 140 };
    network.set("https://api.openai.com/v1/chat/completions", () => {
      if (!streaming)
        return Response.json({
          id: "fixture-nonstream",
          model: "gpt-4o-mini",
          choices: [
            { index: 0, message: { role: "assistant", content: "Fixture" }, finish_reason: "stop" },
          ],
          usage,
        });
      const chunk = { id: "fixture-stream", model: "gpt-4o-mini", object: "chat.completion.chunk" };
      const start =
        "data: " +
        JSON.stringify({
          ...chunk,
          choices: [{ index: 0, delta: { role: "assistant", content: "Fixture stream" } }],
        });
      const end =
        "data: " +
        JSON.stringify({
          ...chunk,
          choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
          usage,
        });
      return new Response(start + "\n\n" + end + "\n\ndata: [DONE]\n\n", {
        headers: { "content-type": "text/event-stream" },
      });
    });
    let hasSearchUnits = true;
    network.set(euBase + "/rerank", () =>
      Response.json({
        id: "fixture-rerank",
        results: [{ index: 0, relevance_score: 0.9 }],
        ...(hasSearchUnits && { usage: { search_units: 2, total_tokens: 260 } }),
      })
    );
    network.set(euBase + "/embeddings", () =>
      Response.json({
        data: [{ index: 0, embedding: [0.1, 0.2] }],
        usage: { prompt_tokens: 1_000, cost: 0.003 },
      })
    );
    network.set(
      "https://api.openai.com/v1/audio/speech",
      () =>
        new Response(new Uint8Array([82, 73, 70, 70]), {
          headers: { "content-type": "audio/wav" },
        })
    );
    network.set("https://api.mistral.ai/v1/ocr", () =>
      Response.json({
        pages: [{ index: 0, markdown: "OCR fixture" }],
        usage_info: { pages_processed: 3 },
      })
    );
    network.set("https://api.openai.com/v1/images/generations", () =>
      Response.json({
        created: 1,
        data: [{ b64_json: referencePng }],
        usage: { input_tokens: 50, output_tokens: 25_000 },
      })
    );
    network.set("https://openrouter.ai/api/v1/images", () =>
      Response.json({
        data: [{ b64_json: referencePng }],
        usage: { cost: 0.021 },
      })
    );

    await success(
      await chat(request("chat/completions", modelKey, sign(userOne), chatBody(false)))
    );
    streaming = true;
    const streamedResponse = await chat(
      request("chat/completions", modelKey, sign(userTwo), chatBody(true))
    );
    await success(streamedResponse); // Consume outside the originating request context.
    streaming = false;
    const reranked = await rerank(request("rerank", modelKey, sign(userOne), rerankBody));
    near(Number(reranked.headers.get("x-omniroute-response-cost")), 0.004);
    await success(reranked);
    await success(
      await embeddings(
        request("embeddings", mediaKey, sign(userOne), {
          model: "eu-openrouter/mistralai/mistral-embed-2312",
          input: ["Embedding fixture"],
        })
      )
    );
    await success(
      await speech(
        request("audio/speech", mediaKey, sign(userTwo), {
          model: "openai/tts-1",
          input: "Bonjour.",
          voice: "alloy",
          response_format: "wav",
        })
      )
    );
    await success(await ocr(request("ocr", ocrKey, sign(userOne), ocrBody)));
    await success(
      await generate(
        request("images/generations", generationKey, sign(userTwo), {
          model: "openai/gpt-image-2",
          prompt: "Fixture generation",
        })
      )
    );
    const form = new FormData();
    form.set("model", "openrouter/" + editModel);
    form.set("prompt", "Fixture edit");
    form.append(
      "image[]",
      new Blob([Buffer.from(referencePng, "base64")], { type: "image/png" }),
      "ref.png"
    );
    await success(
      await edit(
        new Request("http://localhost/api/v1/images/edits", {
          method: "POST",
          headers: { Authorization: "Bearer " + editKey.key, [identityHeader]: sign(userOne) },
          body: form,
        })
      )
    );
    await success(await ocr(request("ocr", ocrKey, sign(userTwo, {}, "bad-signature"), ocrBody)));
    await success(await ocr(request("ocr", outside, sign(userTwo), ocrBody)));
    hasSearchUnits = false;
    const unknown = await rerank(request("rerank", modelKey, sign(userTwo), rerankBody));
    assert.equal(unknown.headers.get("x-omniroute-response-cost"), null);
    assert.equal(unknown.headers.get("x-omniroute-cost-status"), "unknown");
    await success(unknown);

    const rows = dbRows();
    assert.equal(dispatched.length, 11);
    assert.deepEqual(
      rows.map((row) => [row.api_key_id, row.end_user_id, row.endpoint]),
      [
        [modelKey.id, userOne, "/api/v1/chat/completions"],
        [modelKey.id, userTwo, "/api/v1/chat/completions"],
        [modelKey.id, userOne, "/v1/rerank"],
        [mediaKey.id, userOne, "/v1/embeddings"],
        [mediaKey.id, userTwo, "/v1/audio/speech"],
        [ocrKey.id, userOne, "/v1/ocr"],
        [generationKey.id, userTwo, "/v1/images/generations"],
        [editKey.id, userOne, "/v1/images/edits"],
        [ocrKey.id, null, "/v1/ocr"],
        [outside.id, null, "/v1/ocr"],
        [modelKey.id, userTwo, "/v1/rerank"],
      ]
    );
    near(Number(rows[2].calculated_cost_usd), 0.004);
    near(Number(rows[3].provider_cost_usd), 0.003);
    near(Number(rows[7].provider_cost_usd), 0.021);
    assert.equal(rows[10].calculated_cost_usd, null);
    assert.equal((await report(reportingRequest(null))).status, 401);
    assert.equal((await report(reportingRequest(modelKey.key))).status, 401);
    assert.equal((await report(reportingRequest(otherReader.secret))).status, 403);
    assert.equal(
      (await report(reportingRequest(reader.secret, { apiKeyIds: outside.id }))).status,
      400
    );
    const result = await report(reportingRequest(reader.secret));
    assert.equal(result.status, 200);
    assert.equal(result.headers.get("cache-control"), "no-store");
    const data = await result.json();
    assert.equal(data.schemaVersion, "pmoc.agent-user-costs/1");
    assert.deepEqual(data.window, {
      start: range.startDate,
      end: range.endDate,
      timeZone: range.timeZone,
    });
    assert.deepEqual(
      data.rows.map((row) => [row.userId, row.requests, row.requestsWithoutCost]),
      [
        [userTwo, 4, 1],
        [userOne, 5, 0],
        [null, 1, 0],
      ]
    );
    near(data.rows[0].costUsd, 0.0004 + 0.00008 + 1.00025);
    near(data.rows[1].costUsd, 0.0004 + 0.004 + 0.003 + 0.012 + 0.021);
    near(data.rows[2].costUsd, 0.012);

    assert.equal(await waitForCallLogSaves(10_000), true);
    const logs = JSON.stringify(getDbInstance().prepare("SELECT * FROM call_logs").all());
    for (const privateValue of [identityName, identityEmail, "x-openwebui-user-jwt"])
      assert.ok(!logs.includes(privateValue) && !JSON.stringify(data).includes(privateValue));
    t.diagnostic("Synthetic person-cost receipt: " + JSON.stringify(data));
  }));

test("the legacy callback dedup never collapses two users on the same shared key and timestamp", async () => {
  const persist = withOpenWebUiUsageActor(async (_request: Request) => {
    admitOpenWebUiUsageKey(modelKey.id);
    await Promise.resolve();
    const entry = {
      provider: "openai",
      model: "fixture-dedupe",
      timestamp: created,
      apiKeyId: modelKey.id,
      tokens: { input: 1, output: 1 },
    };
    await saveRequestUsage(entry);
    await saveRequestUsage(entry);
  });
  await Promise.all(
    [userOne, userTwo].map((id) =>
      persist(request("chat/completions", modelKey, sign(id), chatBody(false)))
    )
  );
  const rows = getDbInstance()
    .prepare<{ end_user_id: string }>(
      "SELECT end_user_id FROM usage_history WHERE model = 'fixture-dedupe' ORDER BY end_user_id"
    )
    .all();
  assert.deepEqual(
    rows.map((row) => row.end_user_id),
    [userOne, userTwo]
  );
});

test("adding the user column preserves historical billed usage and is replay-safe", () => {
  const db = getDbInstance();
  const version = "20261202193000";
  assert.ok(db.prepare("SELECT version FROM _omniroute_migrations WHERE version = ?").get(version));
  const before = db
    .prepare(
      "SELECT id, api_key_id, timestamp, provider_cost_usd, calculated_cost_usd FROM usage_history ORDER BY id"
    )
    .all();
  assert.ok(before.length >= 11);
  // Roll a test-only schema back to the exact pre-feature shape, never transform real data.
  db.exec("ALTER TABLE usage_history DROP COLUMN end_user_id");
  db.prepare("DELETE FROM _omniroute_migrations WHERE version = ?").run(version);
  runMigrations(db);
  runMigrations(db);
  assert.deepEqual(
    db
      .prepare(
        "SELECT id, api_key_id, timestamp, provider_cost_usd, calculated_cost_usd FROM usage_history ORDER BY id"
      )
      .all(),
    before
  );
  assert.equal(
    db
      .prepare<{ n: number }>(
        "SELECT COUNT(*) AS n FROM usage_history WHERE end_user_id IS NOT NULL"
      )
      .get()?.n,
    0
  );
  assert.equal(
    db
      .prepare<{ n: number }>("SELECT COUNT(*) AS n FROM _omniroute_migrations WHERE version = ?")
      .get(version)?.n,
    1
  );
});
