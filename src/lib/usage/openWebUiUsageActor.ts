import { AsyncLocalStorage } from "node:async_hooks";
import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import {
  isOpenWebUiUserHeader,
  OPEN_WEBUI_USER_JWT,
} from "@/shared/constants/openWebUiUsageHeaders";

const uuid = z
  .string()
  .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
const policySchema = z.object({
  secret: z.string().regex(/^[A-Za-z0-9_-]{43,128}$/),
  keyIds: z
    .array(uuid)
    .min(1)
    .max(16)
    .refine((ids) => new Set(ids).size === ids.length),
});
const jwtHeader = z.object({ alg: z.literal("HS256"), typ: z.literal("JWT").optional() }).strict();
const jwtClaims = z.object({
  iss: z.literal("open-webui"),
  sub: uuid,
  iat: z.number().int().nonnegative(),
  exp: z.number().int().nonnegative(),
});
const maxTokenBytes = 4096;
const maxAgeSeconds = 300;
const skewSeconds = 10;

export type OpenWebUiUsagePolicy = {
  secret: string;
  keyIds: ReadonlySet<string>;
};

/** Opt-in for one trusted Open WebUI instance and its existing key IDs, not key values. */
export function readOpenWebUiUsagePolicy(
  env: NodeJS.ProcessEnv = process.env
): OpenWebUiUsagePolicy | null {
  const secret = env.OPENWEBUI_USAGE_SIGNING_SECRET;
  const keys = env.OPENWEBUI_USAGE_API_KEY_IDS;
  if (
    !secret ||
    !keys ||
    keys.length > 16 * 37 ||
    secret === env.JWT_SECRET ||
    secret === env.API_KEY_SECRET
  )
    return null;
  const policy = policySchema.safeParse({ secret, keyIds: keys.split(",").map((id) => id.trim()) });
  return policy.success
    ? { secret: policy.data.secret, keyIds: new Set(policy.data.keyIds) }
    : null;
}

export function isOpenWebUiUsageKey(keyId: string | null | undefined): boolean {
  return Boolean(keyId && readOpenWebUiUsagePolicy()?.keyIds.has(keyId));
}

function decodeSegment(encoded: string): Buffer {
  if (!/^[A-Za-z0-9_-]+$/.test(encoded)) throw new Error("Invalid assertion segment");
  const bytes = Buffer.from(encoded, "base64url");
  if (bytes.toString("base64url") !== encoded) throw new Error("Invalid assertion encoding");
  return bytes;
}

/** Never return the raw assertion, email, display name, or role. */
export function verifyOpenWebUiUsageSubject(
  token: string,
  secret: string,
  now: number = Date.now()
): string | null {
  if (token.length > maxTokenBytes || !Number.isSafeInteger(now) || now < 0) return null;
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  const [header, payload, signature] = parts;
  try {
    const presented = decodeSegment(signature);
    const expected = createHmac("sha256", secret)
      .update(header + "." + payload)
      .digest();
    if (presented.length !== expected.length || !timingSafeEqual(presented, expected)) return null;
    const decodeJson = (value: string): unknown =>
      JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(decodeSegment(value)));
    if (!jwtHeader.safeParse(decodeJson(header)).success) return null;
    const claims = jwtClaims.safeParse(decodeJson(payload));
    if (!claims.success) return null;
    const { exp, iat, sub } = claims.data;
    const current = Math.floor(now / 1000);
    if (
      iat > current + skewSeconds ||
      iat < current - maxAgeSeconds ||
      exp <= current ||
      exp <= iat ||
      exp - iat > maxAgeSeconds
    )
      return null;
    return sub;
  } catch {
    return null;
  }
}

type UsageActor = {
  userId: string;
  keyIds: ReadonlySet<string>;
  admittedKeyId: string | null;
};
const actorStorage = new AsyncLocalStorage<UsageActor | null>();

/**
 * Remove identity headers before any validation, logging, plugin or provider work.
 * The signing assertion alone never authenticates an inference request.
 */
export function withOpenWebUiUsageActor<Args extends unknown[], Result>(
  handler: (request: Request, ...args: Args) => Result
): (request: Request, ...args: Args) => Result {
  return (request, ...args) => {
    const assertion = request.headers.get(OPEN_WEBUI_USER_JWT);
    const privateHeaders = [...request.headers.keys()].filter(isOpenWebUiUserHeader);
    let clean = request;
    if (privateHeaders.length) {
      const headers = new Headers(request.headers);
      for (const name of privateHeaders) headers.delete(name);
      // The server adapter can supply a Request from a different Fetch implementation.
      // Construct from its URL instead of relying on the constructor's Request brand check.
      const init: RequestInit & { duplex: "half" } = {
        method: request.method,
        headers,
        body: request.body,
        signal: request.signal,
        duplex: "half",
      };
      clean = new Request(request.url, init);
    }
    const policy = assertion ? readOpenWebUiUsagePolicy() : null;
    const userId =
      assertion && policy ? verifyOpenWebUiUsageSubject(assertion, policy.secret) : null;
    const actor = userId && policy ? { userId, keyIds: policy.keyIds, admittedKeyId: null } : null;
    return actorStorage.run(actor, () => handler(clean, ...args));
  };
}

/** Only called by the existing API-key gate after successful policy admission. */
export function admitOpenWebUiUsageKey(keyId: string): void {
  const actor = actorStorage.getStore();
  if (actor?.keyIds.has(keyId) && actor.admittedKeyId === null) actor.admittedKeyId = keyId;
}

export function getOpenWebUiUsageUserId(keyId: string | null): string | null {
  const actor = actorStorage.getStore();
  return actor && keyId && keyId === actor.admittedKeyId ? actor.userId : null;
}

/** Completion can run when a stream consumer, not the originating POST, pulls data. */
export function bindOpenWebUiUsageActor<Args extends unknown[], Result>(
  callback: (...args: Args) => Result
): (...args: Args) => Result {
  const actor = actorStorage.getStore() ?? null;
  return (...args) => actorStorage.run(actor, () => callback(...args));
}
