// Executed inside a network-isolated, disposable qualification container only.
const assert = require("node:assert/strict");
const { createHash, randomBytes } = require("node:crypto");
const fs = require("node:fs");
const { createRequire } = require("node:module");
const Database = createRequire("/app/package.json")("better-sqlite3");
const db = new Database("/app/data/storage.sqlite");
const metaPath = "/tmp/house-usage-meta.json";
const dataExport = "/tmp/house-usage-export.sqlite";
const userId = (index) => `00000000-0000-4000-8000-${index.toString(16).padStart(12, "0")}`;
const keys = Array.from({ length: 5 }, (_, i) => userId(i + 1));
const actors = [userId(10), userId(11)];
const reportingTokenId = "tok_" + userId(15);
const provider = "synthetic-usage-provider";
const migrationVersion = "20261202193000";
const digest = (data) => createHash("sha256").update(JSON.stringify(data)).digest("hex");
const endpoints = [
  "/v1/chat/completions",
  "/v1/embeddings",
  "/v1/ocr",
  "/v1/images/generations",
  "/v1/images/edits",
];
const historical = () => ({
  keys: digest(db.prepare("SELECT id,name,key,allowed_models FROM api_keys ORDER BY id").all()),
  rows: digest(
    db
      .prepare(
        "SELECT id, api_key_id, timestamp, endpoint, provider_cost_usd, calculated_cost_usd " +
          "FROM usage_history WHERE model LIKE 'synthetic-usage-legacy-%' ORDER BY id"
      )
      .all()
  ),
});
const userColumn = () =>
  db
    .prepare("PRAGMA table_info(usage_history)")
    .all()
    .find((column) => column.name === "end_user_id");

function assertUpgraded() {
  assert.equal(userColumn()?.type, "TEXT");
  assert.equal(userColumn()?.notnull, 0);
  assert.equal(
    db
      .prepare("SELECT COUNT(*) AS n FROM _omniroute_migrations WHERE version=?")
      .get(migrationVersion).n,
    1
  );
}

function prepareRow(attributed) {
  return db.prepare(
    "INSERT INTO usage_history(timestamp,provider,model,api_key_id,endpoint,success," +
      "tokens_input,tokens_output,provider_cost_usd" +
      (attributed ? ",end_user_id" : "") +
      ") VALUES (?,?,?,?,?,1,0,0,?" +
      (attributed ? ",?" : "") +
      ")"
  );
}

async function seed() {
  assert.equal(userColumn(), undefined);
  const timestamp = new Date(Date.now() - 3_600_000).toISOString();
  const keysInsert = db.prepare(
    "INSERT INTO api_keys(id,name,key,allowed_models,created_at) VALUES (?,?,?,?,?)"
  );
  const oldRow = prepareRow(false);
  for (const [i, id] of keys.entries()) {
    keysInsert.run(
      id,
      `Synthetic usage ${i + 1}`,
      `synthetic-not-an-inference-secret-${i}`,
      "[]",
      timestamp
    );
    oldRow.run(
      timestamp,
      provider,
      `synthetic-usage-legacy-${i}`,
      id,
      endpoints[i],
      0.01 * (i + 1)
    );
  }
  const token = "oma_live_" + randomBytes(32).toString("base64url");
  db.prepare(
    "INSERT INTO cli_access_tokens(id,token_hash,token_prefix,name,scope,created_at) " +
      "VALUES (?,?,?,?,'read',?)"
  ).run(
    reportingTokenId,
    createHash("sha256").update(token).digest("hex"),
    token.slice(0, 12),
    "Synthetic read",
    timestamp
  );
  fs.writeFileSync(metaPath, JSON.stringify({ timestamp, token, history: historical() }), {
    mode: 0o600,
  });
  await db.backup(dataExport);
  return { sharedKeys: 5, historicalRows: 5 };
}

function upgrade(meta) {
  assertUpgraded();
  assert.deepEqual(historical(), meta.history);
  assert.equal(
    db.prepare("SELECT COUNT(*) AS n FROM usage_history WHERE end_user_id IS NOT NULL").get().n,
    0
  );
  const priced = prepareRow(true);
  for (const [i, id] of keys.entries()) {
    priced.run(
      meta.timestamp,
      provider,
      `synthetic-usage-new-${i}`,
      id,
      endpoints[i],
      0.02 * (i + 1),
      i < 3 ? actors[0] : actors[1]
    );
  }
  priced.run(
    meta.timestamp,
    provider,
    "synthetic-usage-unpriced",
    keys[4],
    endpoints[4],
    null,
    actors[1]
  );
  return { historicalRowsUnchanged: 5, sharedKeysUnchanged: 5, additiveMigration: true };
}

function reportUrl(timestamp) {
  const params = new URLSearchParams({
    view: "endUserCosts",
    startDate: timestamp,
    endDate: timestamp,
    timeZone: "UTC",
  });
  return "http://127.0.0.1:20128/api/usage/analytics?" + params;
}

async function verifyReport(meta) {
  assertUpgraded();
  assert.deepEqual(historical(), meta.history);
  const url = reportUrl(meta.timestamp);
  const denied = await fetch(url, { signal: AbortSignal.timeout(8000) });
  assert.equal(denied.status, 401);
  const response = await fetch(url, {
    headers: { Authorization: "Bearer " + meta.token },
    signal: AbortSignal.timeout(10000),
  });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  const payload = await response.json();
  assert.equal(payload.currency, "USD");
  const bySubject = new Map(payload.rows.map((row) => [row.userId, row]));
  assert.equal(bySubject.size, 3);
  for (const [subject, requests, unpriced, cost] of [
    [actors[0], 3, 0, 0.12],
    [actors[1], 3, 1, 0.18],
    [null, 5, 0, 0.15],
  ]) {
    const row = bySubject.get(subject);
    assert.equal(row?.requests, requests);
    assert.equal(row.requestsWithoutCost, unpriced);
    assert.ok(Math.abs(row.costUsd - cost) < 1e-10);
  }
  return {
    sharedKeys: 5,
    subjects: 2,
    unattributed: 5,
    unpriced: 1,
    requests: 11,
    unauthorizedRejected: true,
  };
}

async function main(mode) {
  if (mode === "seed") return seed();
  if (mode === "off") {
    assertUpgraded();
    const result = await fetch(reportUrl(new Date().toISOString()), {
      signal: AbortSignal.timeout(8000),
    });
    assert.equal(result.status, 404);
    return { optInDisabled: true };
  }
  const meta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
  if (mode === "upgrade") return upgrade(meta);
  if (mode === "report") return verifyReport(meta);
  if (mode === "report-export") {
    const result = await verifyReport(meta);
    await db.backup(dataExport);
    return result;
  }
  if (mode === "restore") {
    assert.equal(userColumn(), undefined);
    assert.deepEqual(historical(), meta.history);
    return { originalKeysAndCostsRestored: true, source: "pre-upgrade SQLite snapshot" };
  }
  throw new Error("Unrecognized fixture mode");
}

main(process.env.FIXTURE_MODE)
  .then((result) => {
    db.close();
    console.log(JSON.stringify(result));
  })
  .catch((error) => {
    db.close();
    console.error(error.name);
    process.exitCode = 1;
  });
