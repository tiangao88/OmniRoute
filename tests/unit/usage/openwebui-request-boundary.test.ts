import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import test from "node:test";
import { Request as AdapterRequest } from "undici";

import {
  admitOpenWebUiUsageKey,
  getOpenWebUiUsageUserId,
  withOpenWebUiUsageActor,
} from "@/lib/usage/openWebUiUsageActor";

const signingSecret = "synthetic-openwebui-request-boundary-key-only";
const subject = "00000000-0000-4000-8000-000000000033";
const keyId = "00000000-0000-4000-8000-000000000044";
const url = "http://localhost/v1/chat/completions?fixture=1";

function signSubject(): string {
  const iat = Math.floor(Date.now() / 1000);
  const header = Buffer.from(JSON.stringify({ alg: "HS256" })).toString("base64url");
  const claims = Buffer.from(
    JSON.stringify({ iss: "open-webui", sub: subject, iat, exp: iat + 300 })
  ).toString("base64url");
  const payload = header + "." + claims;
  return payload + "." + createHmac("sha256", signingSecret).update(payload).digest("base64url");
}

test("scrubs a signed request from a different Fetch implementation without losing its body", async (t) => {
  const env = {
    OPENWEBUI_USAGE_SIGNING_SECRET: signingSecret,
    OPENWEBUI_USAGE_API_KEY_IDS: keyId,
  };
  for (const [name, value] of Object.entries(env)) {
    const previous = process.env[name];
    process.env[name] = value;
    t.after(() => {
      if (previous === undefined) delete process.env[name];
      else process.env[name] = previous;
    });
  }
  const body = { messages: [{ role: "user", content: "Synthetic fixture" }], stream: true };
  const controller = new AbortController();
  const incoming = new AdapterRequest(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: "Bearer synthetic-fixture-key",
      "x-correlation-id": "synthetic-correlation",
      "x-openwebui-user-jwt": signSubject(),
      "x-openwebui-user-name": "Synthetic identity",
    },
    body: JSON.stringify(body),
    signal: controller.signal,
  });
  let observedSignal: AbortSignal | undefined;
  const handle = withOpenWebUiUsageActor(async (request) => {
    assert.equal(request.url, url);
    assert.equal(request.method, "POST");
    assert.equal(request.headers.get("authorization"), "Bearer synthetic-fixture-key");
    assert.equal(request.headers.get("x-correlation-id"), "synthetic-correlation");
    assert.ok(![...request.headers.keys()].some((name) => name.startsWith("x-openwebui-user-")));
    assert.equal(request.bodyUsed, false);
    observedSignal = request.signal;
    assert.equal(getOpenWebUiUsageUserId(keyId), null);
    admitOpenWebUiUsageKey(keyId);
    assert.equal(getOpenWebUiUsageUserId(keyId), subject);
    return request.json();
  });
  assert.deepEqual(await handle(incoming as unknown as Request), body);
  controller.abort();
  assert.equal(observedSignal?.aborted, true);
  assert.equal(getOpenWebUiUsageUserId(keyId), null);
});

test("leaves an ordinary request untouched when there are no identity headers", () => {
  const request = new Request(url, { method: "POST", body: "Synthetic fixture" });
  const handle = withOpenWebUiUsageActor((received) => received);
  assert.equal(handle(request), request);
});
